//! Staffing, on unless the person turns it off: bounded once per host and never interrupting a
//! working agent.
use crate::bridge::{AgentState, BridgeError, KitchenBridge};
use crate::reply_review;
use crate::reserved::Reserved;
use crate::store::{self, Project};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

pub const EVERY: Duration = Duration::from_secs(60);
const COOLDOWN: i64 = 300;
const IDLE: i64 = 600;
const REVIEWER_FLOOR: usize = 2;
const REVIEW_BACKLOG: usize = 2;
const MAX_REVIEWERS: usize = 6;
/// A project with work waiting that others were hired ahead of this many times, for each other
/// project waiting there, goes next, however much more active they are, so none waits forever.
/// Each pick passes over every other project, so a limit that didn't grow with them would have
/// someone always due, and the places would just go round.
const MOST_PASSED_OVER: u32 = 3;
/// The kitchen role of the agents a project's lead hands research questions to.
pub(crate) const RESEARCHER: &str = "researcher";
const MAX_RESEARCHERS: usize = 6;
/// The researcher role file Yoke writes on a Mac whose roles folder has none.
const RESEARCHER_ROLE: &str = "You are a researcher in this project. The project's lead hands you questions that need \
more than a few seconds of looking into. Research each one, answer it, and report back to the lead with what \
you found and how sure you are.\nNever claim tasks from the tracker, take code reviews, or \
change files unless a question asks you to. When nothing is asked, stay idle.\n";
/// A Mac takes on more work only with more idle CPU than this, in percent: the room rule
/// every agent runs before claiming a task (`crate::preamble::ROOM_OK`), CPU under 85% busy.
const HIRE_IDLE_CPU: f64 = 100.0 - crate::preamble::ROOM_MAX_BUSY_CPU;
const FILE: &str = "autoscaler.json";
const LOG: &str = "autoscaler-actions.jsonl";

/// Whether the person has pinned `agent` with Keep, as saved now.
pub(crate) fn is_kept(dir: &Path, project: &str, agent: &str) -> std::io::Result<bool> {
    let state: State = store::read_json(&dir.join(FILE))?.unwrap_or_default();
    Ok(state.kept.contains(&format!("{project}:{agent}")))
}

/// [`is_kept`], and true while the list can't be read, which is logged once each time that starts:
/// auto-retire asks at every look at an idle agent.
pub(crate) fn may_be_kept(dir: &Path, project: &str, agent: &str) -> bool {
    static UNREAD: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());
    let mut unread = UNREAD.lock().unwrap_or_else(|e| e.into_inner());
    match is_kept(dir, project, agent) {
        Ok(kept) => {
            unread.remove(dir);
            kept
        }
        Err(e) => {
            if unread.insert(dir.into()) {
                crate::report::record(&format!(
                    "The Keep list can't be read, so auto-retire keeps every agent: {e}"
                ));
            }
            true
        }
    }
}
type ReadinessCache = BTreeMap<String, (Instant, bool)>;
static READINESS: LazyLock<Mutex<ReadinessCache>> = LazyLock::new(|| Mutex::new(BTreeMap::new()));
fn cached_readiness(key: String, check: impl FnOnce() -> bool) -> bool {
    let hit = READINESS.lock().ok().and_then(|m| m.get(&key).copied());
    if let Some((_, ready)) = hit.filter(|(at, _)| at.elapsed() < Duration::from_secs(300)) {
        return ready;
    }
    let ready = check();
    if let Ok(mut cache) = READINESS.lock() {
        cache.insert(key, (Instant::now(), ready));
    }
    ready
}

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Change {
    pub project: String,
    pub host: String,
    pub name: String,
    pub backend: String,
    pub hire: bool,
    #[serde(default)]
    pub work: bool,
    #[serde(default)]
    pub reviewer: bool,
    #[serde(default)]
    pub researcher: bool,
    #[serde(default)]
    pub owner_since: Option<u64>,
    pub at: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Managed {
    pub change: Change,
    pub owner_since: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct State {
    pub enabled: bool,
    /// The person set the switch, or turned it off with Undo. Until then staffing is on.
    #[serde(default)]
    chosen: bool,
    /// The one-time note that an update switched staffing on is still owed: until the person
    /// closes it, sets the switch or presses Undo.
    #[serde(default)]
    announce: bool,
    pub note: String,
    pub last: Option<Change>,
    pub pending: Option<Change>,
    #[serde(default)]
    pub kept: BTreeSet<String>,
    #[serde(default)]
    managed: Vec<Managed>,
    #[serde(default)]
    idle_since: BTreeMap<String, i64>,
    #[serde(default)]
    changed: BTreeMap<String, i64>,
    /// How many build agents went to other projects on its Mac while each project's work waited.
    #[serde(default)]
    passed_over: BTreeMap<String, u32>,
    #[serde(default)]
    observed: i64,
}

#[derive(Clone)]
pub(crate) struct Pool {
    project: Project,
    /// Tasks an agent could start; none in a project too quiet for background work.
    ready: usize,
    /// How active the person has been in the project (`crate::activity`).
    activity: f64,
    work_known: bool,
    /// Whether this pass may change the reviewer pool. Their work is the tickets queued on them.
    reviews_known: bool,
    reviewer_staffing_enabled: bool,
    agents: Vec<AgentState>,
    owned: BTreeMap<String, u64>,
    reserved: BTreeSet<String>,
    available: BTreeSet<String>,
    /// Idle agents a person's message still waits for.
    holding: BTreeSet<String>,
    /// Agents kept for one person (`crate::reserved`), which `agents` leaves out.
    personal: BTreeSet<String>,
}
pub(crate) struct Host {
    name: String,
    capacity: usize,
    idle: f64,
    count: usize,
    reviewers: usize,
    idle_reviewers: usize,
    codex: usize,
    claude: usize,
    pools: Vec<Pool>,
}

/// All in: 4 GiB and one logical core per agent, with 8 GiB reserved for the Mac.
fn budget(cores: f64, bytes: f64) -> Option<usize> {
    if !cores.is_finite() || !(1.0..=4096.0).contains(&cores) || !bytes.is_finite() || bytes <= 0.0
    {
        return None;
    }
    Some(
        (((bytes / 1_073_741_824.0 - 8.0) / 4.0)
            .floor()
            .max(0.0)
            .min(cores) as usize)
            .max(1),
    )
}
/// Run after `crate::capacity::PROBE`: free GiB on the disk holding the home folder, then the
/// free disk in GiB that the room check every agent runs before claiming a task
/// (`crate::preamble::ROOM_OK`) and `scripts/cargo-slot.sh` want, `YOKE_CARGO_MIN_FREE_GIB`
/// (20; 0 for no limit). It reads that variable where staffing's commands run (the app's own
/// environment on this Mac, the SSH login's on another), while a claim reads it in the agent's,
/// so one set only in a shell profile reaches claims and not this. A claim reads the disk of
/// its project's folder; on a Mac that keeps a project on another volume this reads the home
/// disk instead. Without an Available figure
/// from df it prints nothing, so the probe is incomplete. The case pattern opens with `(` as
/// the claim's does.
const DISK_PROBE: &str = r#"fl=${YOKE_CARGO_MIN_FREE_GIB:-20}; case $fl in (''|*[!0-9]*) fl=20;; esac
df -Pk "$HOME" | awk -v floor="$fl" '/^Filesystem/ { d = NR + 1 } NR == d { for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+%$/) { print int($(i - 1) / 1048576), floor + 0; exit } }'
"#;

/// What staffing measures a Mac with.
fn room_probe() -> String {
    format!("{}{DISK_PROBE}", crate::capacity::PROBE)
}

/// The staffing probe's six numbers: logical cores, memory bytes, free memory %, idle CPU %,
/// free disk GiB and the free disk wanted in GiB.
fn probe(text: &str) -> std::result::Result<[f64; 6], &'static str> {
    let v: Vec<f64> = text
        .split_whitespace()
        .map(str::parse)
        .collect::<std::result::Result<_, _>>()
        .map_err(|_| "Room probe invalid")?;
    match v[..] {
        [cores, bytes, memory, idle, free, floor]
            if v.iter().all(|n| n.is_finite())
                && (0.0..=100.0).contains(&memory)
                && (0.0..=100.0).contains(&idle)
                && free >= 0.0
                && floor >= 0.0 =>
        {
            Ok([cores, bytes, memory, idle, free, floor])
        }
        _ => Err("Room probe incomplete (CPU, memory or disk)"),
    }
}

/// The idle CPU staffing goes by on a Mac whose probe read `v`: none on a disk under the floor,
/// where every agent's claim refuses, as under memory pressure (`room_idle`).
fn room(v: [f64; 6]) -> f64 {
    let [_, _, memory, idle, free, floor] = v;
    if floor > 0.0 && free < floor {
        0.0
    } else {
        room_idle(memory, idle)
    }
}

/// An agent someone else asked for (an Owner invited to a shared project) is refused on a Mac
/// with no room: this is for that person to read.
pub(crate) const NO_ROOM: &str =
    "The owner's Mac is running all the agents it has room for right now. Try again later.";
/// The same, when the host's Mac couldn't tell whether it has room.
pub(crate) const ROOM_UNKNOWN: &str =
    "The owner's Mac couldn't check whether it has room for another agent. Try again later.";

/// Whether a Mac whose probe read `text`, running `running` agents, has room for one more by
/// the rule automatic staffing adds by: under its budget, with CPU, memory and disk to spare. None
/// when the probe can't be read.
fn room_for_one(text: &str, running: usize) -> Option<bool> {
    let v = probe(text).ok()?;
    Some(running < budget(v[0], v[1])? && room(v) > HIRE_IDLE_CPU)
}

/// Measured now: whether `host` has room for one more agent, counting every agent in its
/// running swarms as automatic staffing does. Err is for a person to read.
pub(crate) fn room_for_another(b: &KitchenBridge, host: &str) -> std::result::Result<(), String> {
    let measured = (|| -> Option<bool> {
        let metrics = b
            .run(
                host,
                None,
                &["/bin/sh".into(), "-c".into(), room_probe()],
                Duration::from_secs(10),
            )
            .ok()
            .filter(|out| out.success())?;
        let mut running = 0;
        for k in b
            .list_kitchens(host)
            .ok()?
            .into_iter()
            .filter(|k| k.running)
        {
            let text = b.kitchen_call(host, &k.id, &["status"]).ok()?;
            let roster = crate::bridge::parse_status(&text).ok()?;
            running += roster.agents.iter().filter(|a| a.state != "exited").count();
        }
        room_for_one(&metrics.stdout, running)
    })();
    match measured {
        Some(true) => Ok(()),
        Some(false) => Err(NO_ROOM.into()),
        None => Err(ROOM_UNKNOWN.into()),
    }
}

/// Only build workers can take ready beads. Reviewers stay on their own queue.
pub(crate) fn free(a: &AgentState) -> bool {
    let builder_role = matches!(a.role.as_str(), "cook" | "eng" | "");
    builder_role
        && !a.name.to_ascii_lowercase().starts_with("reviewer")
        && a.state == "idle"
        && a.active.is_none()
        && a.queued == Some(0)
        && a.blocked.is_none()
        && a.paused.is_none()
}
impl Pool {
    fn unmet_builds(&self) -> usize {
        self.ready
            .saturating_sub(self.agents.iter().filter(|a| free(a)).count())
    }

    fn needs_builder(&self) -> bool {
        !self.available.is_empty() && self.unmet_builds() > 0
    }

    fn review_load(&self) -> Option<ReviewLoad> {
        // Turning off AI explicitly stops new reviews.
        (self.reviews_known || !self.reviewer_staffing_enabled)
            .then(|| ReviewLoad::read(&self.agents))
    }
}
fn idle_for(a: &AgentState, reviewer: bool) -> bool {
    if reviewer {
        reply_review::reviewer_ready(a)
    } else if a.role == RESEARCHER {
        researcher_ready(a)
    } else {
        free(a)
    }
}

/// A researcher with nothing to do: the one the lead can hand its next question to.
fn researcher_ready(a: &AgentState) -> bool {
    a.role == RESEARCHER
        && a.state == "idle"
        && a.active.is_none()
        && a.queued == Some(0)
        && a.blocked.is_none()
        && a.paused.is_none()
}

/// The researcher number in a name such as `researcher-2`, for retiring the newest first.
fn researcher_number(name: &str) -> usize {
    name.strip_prefix(RESEARCHER)
        .and_then(|n| n.strip_prefix('-'))
        .and_then(|n| n.parse().ok())
        .unwrap_or(usize::MAX)
}

/// Keeps one idle researcher warm in a project whose lead is running, whether or not automatic
/// staffing is on: the next one is hired only when every live one is busy and the Mac has room by
/// the rule every hire goes by, and one Yoke added is retired after `IDLE` while another stays idle.
/// No hire while `builds_wait`: ready build work on that Mac takes the room first.
fn researcher_change(
    state: &State,
    h: &Host,
    p: &Pool,
    now: i64,
    builds_wait: bool,
) -> Option<Change> {
    if !lead_running(&p.agents) {
        return None;
    }
    let live: Vec<_> = p
        .agents
        .iter()
        .filter(|a| a.role == RESEARCHER && a.state != "exited")
        .collect();
    let idle = live.iter().filter(|a| researcher_ready(a)).count();
    if idle > 1 {
        let leaving = live
            .iter()
            .filter(|a| {
                researcher_ready(a)
                    && managed(state, p, a)
                    && !state.kept.contains(&format!("{}:{}", p.project.id, a.name))
                    && state
                        .idle_since
                        .get(&key(&p.project.id, &a.name))
                        .is_some_and(|at| now.saturating_sub(*at) >= IDLE)
            })
            .max_by_key(|a| (researcher_number(&a.name), a.name.clone()))?;
        return Some(Change {
            project: p.project.id.clone(),
            host: h.name.clone(),
            name: leaving.name.clone(),
            backend: leaving.backend.clone()?,
            hire: false,
            work: false,
            reviewer: false,
            researcher: true,
            owner_since: p.owned.get(&leaving.name).copied(),
            at: now,
        });
    }
    if builds_wait
        || !live.iter().all(|a| researcher_busy(a))
        || live.len() >= MAX_RESEARCHERS
        || p.available.is_empty()
        || h.count >= h.capacity
        || h.idle <= HIRE_IDLE_CPU
    {
        return None;
    }
    let name = (1..=1000)
        .map(|n| format!("{RESEARCHER}-{n}"))
        .find(|n| !p.reserved.contains(n))?;
    Some(Change {
        researcher: true,
        ..hire_change(p, h, name, false, now)
    })
}

fn lead_running(agents: &[AgentState]) -> bool {
    agents
        .iter()
        .any(|a| a.name == crate::bridge::CHIEF_OF_STAFF && a.state != "exited")
}

/// A researcher at work on a question. One that is idle, starting, paused (for a usage limit or any
/// other reason) or held at a dialog is not, and while there is one no other is hired: a paused one
/// would otherwise bring in another on the same limited account each cooldown.
fn researcher_busy(a: &AgentState) -> bool {
    !matches!(a.state.as_str(), "starting" | "paused")
        && a.paused.is_none()
        && a.blocked.is_none()
        && (a.state == "busy" || a.active.is_some() || a.queued.unwrap_or(0) > 0)
}

/// Whether `agents` is a running lead's swarm whose every live researcher is busy.
fn needs_researcher(agents: &[AgentState]) -> bool {
    lead_running(agents)
        && agents
            .iter()
            .filter(|a| a.role == RESEARCHER && a.state != "exited")
            .all(researcher_busy)
}

fn keeps_backend_coverage(agents: &[AgentState], leaving: &AgentState) -> bool {
    let mut same = false;
    let mut other = false;
    for a in agents
        .iter()
        .filter(|a| a.name != leaving.name && reply_review::reviewer_ready(a))
    {
        if a.backend == leaving.backend {
            same = true;
        } else {
            other = true;
        }
    }
    same || !other
}

struct ReviewLoad {
    idle: usize,
    starting: usize,
    waiting: usize,
    live: usize,
}

impl ReviewLoad {
    fn read(agents: &[AgentState]) -> Self {
        let mut load = Self {
            idle: 0,
            starting: 0,
            waiting: 0,
            live: 0,
        };
        for a in agents
            .iter()
            .filter(|a| a.role == "reviewer" && a.state != "exited")
        {
            load.live += 1;
            if a.blocked.is_some()
                || a.paused.is_some()
                || matches!(a.state.as_str(), "blocked" | "paused")
            {
                continue;
            }
            load.waiting = load.waiting.saturating_add(a.queued.unwrap_or(0) as usize);
            load.idle += usize::from(reply_review::reviewer_ready(a));
            load.starting += usize::from(a.state == "starting" && a.queued == Some(0));
        }
        load
    }

    fn needs_reviewer(&self) -> bool {
        let slots = self.idle + self.starting;
        // A stalled reviewer supplies no capacity. Count it against the total limit
        // so a provider outage cannot consume every available slot.
        self.live < MAX_REVIEWERS
            && (slots < REVIEWER_FLOOR || self.waiting.saturating_sub(slots) >= REVIEW_BACKLOG)
    }

    fn can_retire(&self, floor: usize) -> bool {
        self.idle > floor && self.waiting == 0
    }
}

/// The idle CPU staffing goes by: none while free memory is under the room rule's floor, so a
/// Mac under memory pressure takes on no agent that couldn't then claim a task.
fn room_idle(memory: f64, idle: f64) -> f64 {
    if memory < crate::preamble::ROOM_MIN_MEMORY {
        0.0
    } else {
        idle
    }
}

/// A full host may give up a reviewer only when the build that takes its slot could start:
/// the build hire also needs the same CPU headroom.
fn can_make_build_room(host: &Host) -> bool {
    host.count >= host.capacity
        && host.idle > HIRE_IDLE_CPU
        && host.idle_reviewers > REVIEWER_FLOOR
        && host.pools.iter().any(Pool::needs_builder)
}

/// The project whose waiting work gets `h`'s next free place: one passed over too often, else the
/// one the person has been most active in, then the one with the most work waiting.
fn next_build<'a>(state: &State, h: &'a Host) -> Option<&'a Pool> {
    let waiting = h.pools.iter().filter(|p| p.needs_builder()).count();
    let limit = MOST_PASSED_OVER * waiting.saturating_sub(1).max(1) as u32;
    let passed = |p: &Pool| {
        let n = state.passed_over.get(&p.project.id).copied().unwrap_or(0);
        if n >= limit {
            n
        } else {
            0
        }
    };
    h.pools.iter().filter(|p| p.needs_builder()).max_by(|a, b| {
        passed(a)
            .cmp(&passed(b))
            .then(a.activity.total_cmp(&b.activity))
            .then(a.unmet_builds().cmp(&b.unmet_builds()))
    })
}

/// `chosen` was picked for `h`'s next place: every other project there with work waiting was
/// passed over once more. Counted on the pick, so a hire that keeps failing still lets the
/// others have their turn.
fn pass_over(state: &mut State, h: &Host, chosen: &str) {
    for p in &h.pools {
        let id = &p.project.id;
        // Work that couldn't be read this time may still be waiting.
        if !p.work_known {
            continue;
        }
        if id != chosen && p.unmet_builds() > 0 {
            *state.passed_over.entry(id.clone()).or_default() += 1;
        } else {
            state.passed_over.remove(id);
        }
    }
}

/// How many of a project's `ready` tasks staffing works on: none where the person has been quiet
/// for a week, unless Keep improving is on there. A message from them there ends the quiet.
fn staffable(ready: usize, quiet: bool, improving: bool) -> usize {
    if quiet && !improving {
        0
    } else {
        ready
    }
}

fn hire_change(p: &Pool, h: &Host, name: String, reviewer: bool, at: i64) -> Change {
    let (codex, claude) = if reviewer {
        p.agents
            .iter()
            .filter(|a| a.role == "reviewer" && a.state != "exited")
            .fold((0, 0), |(codex, claude), a| match a.backend.as_deref() {
                Some("codex") => (codex + 1, claude),
                Some("claude") => (codex, claude + 1),
                _ => (codex, claude),
            })
    } else {
        (h.codex, h.claude)
    };
    Change {
        project: p.project.id.clone(),
        host: h.name.clone(),
        name,
        backend: if p.available.contains("codex")
            && (codex <= claude || !p.available.contains("claude"))
        {
            "codex"
        } else {
            "claude"
        }
        .into(),
        hire: true,
        work: false,
        reviewer,
        researcher: false,
        owner_since: None,
        at,
    }
}
fn key(project: &str, name: &str) -> String {
    format!("{project}/{name}")
}
fn ready(beads: &[crate::beads::Bead]) -> usize {
    let open: BTreeSet<_> = beads
        .iter()
        .filter(|b| b.status != "closed")
        .map(|b| b.id.as_str())
        .collect();
    beads
        .iter()
        .filter(|b| {
            b.status == "open"
                && b.issue_type != "epic"
                && b.assignee.as_deref().is_none_or(str::is_empty)
                // Only what agents' own pull would take, or a new agent may find nothing to do.
                && !b
                    .labels
                    .iter()
                    .any(|l| crate::preamble::PULL_SKIPS.split(',').any(|skip| skip == l))
                && crate::beads::clear_to_take(b, beads)
                && !b
                    .dependencies
                    .iter()
                    .any(|d| d.dep_type == "blocks" && open.contains(d.depends_on_id.as_str()))
        })
        .count()
}
fn managed(state: &State, pool: &Pool, a: &AgentState) -> bool {
    state.managed.iter().any(|m| {
        m.change.project == pool.project.id
            && m.change.host == pool.project.kitchen.host
            && m.change.name == a.name
            && m.change.reviewer == (a.role == "reviewer")
            && m.change.researcher == (a.role == RESEARCHER)
            && a.backend.as_deref() == Some(m.change.backend.as_str())
            && pool.owned.get(&a.name) == Some(&m.owner_since)
    })
}
#[cfg(test)]
fn pick(state: &mut State, hosts: &[Host], now: i64) -> Option<Change> {
    pick_in(state, hosts, now, true)
}
/// The next staffing change: only the researchers' unless `all` (automatic staffing is on).
fn pick_in(state: &mut State, hosts: &[Host], now: i64, all: bool) -> Option<Change> {
    for h in hosts {
        for p in &h.pools {
            state.managed.retain(|m| {
                if m.change.project != p.project.id {
                    return true;
                }
                if m.change.host != p.project.kitchen.host {
                    return false;
                }
                if p.owned
                    .get(&m.change.name)
                    .is_some_and(|since| *since != m.owner_since)
                {
                    return false;
                }
                match p.agents.iter().find(|a| a.name == m.change.name) {
                    None => {
                        p.personal.contains(&m.change.name)
                            || now.saturating_sub(m.change.at) < COOLDOWN
                    }
                    Some(a) if a.backend.is_none() => true,
                    Some(a) => {
                        a.backend.as_deref() == Some(m.change.backend.as_str())
                            && (p.owned.get(&a.name) == Some(&m.owner_since)
                                || (m.owner_since == 0 && !p.owned.contains_key(&a.name)))
                    }
                }
            });
        }
    }
    let mut idle = BTreeMap::new();
    for h in hosts {
        for p in &h.pools {
            for a in &p.agents {
                // One a message waits for isn't picked, so a retirement sure to be refused never
                // takes its Mac's turn. Its time starts once the message is over.
                if idle_for(a, a.role == "reviewer")
                    && managed(state, p, a)
                    && !p.holding.contains(&a.name)
                {
                    let k = key(&p.project.id, &a.name);
                    idle.insert(k.clone(), *state.idle_since.get(&k).unwrap_or(&now));
                }
            }
        }
    }
    state.idle_since = idle;
    for h in hosts {
        if state
            .changed
            .get(&h.name)
            .is_some_and(|at| now.saturating_sub(*at) < COOLDOWN)
        {
            continue;
        }
        let builds_wait = all && h.pools.iter().any(Pool::needs_builder);
        if let Some(c) = h
            .pools
            .iter()
            .find_map(|p| researcher_change(state, h, p, now, builds_wait))
        {
            return Some(c);
        }
        if !all {
            continue;
        }
        for p in &h.pools {
            if p.ready > 0 && h.idle > HIRE_IDLE_CPU && h.count <= h.capacity {
                if let Some(a) = p.agents.iter().find(|a| {
                    free(a)
                        && managed(state, p, a)
                        && a.backend.as_ref().is_some_and(|b| p.available.contains(b))
                }) {
                    return Some(Change {
                        project: p.project.id.clone(),
                        host: h.name.clone(),
                        name: a.name.clone(),
                        backend: a.backend.clone()?,
                        hire: false,
                        work: true,
                        reviewer: false,
                        researcher: false,
                        owner_since: p.owned.get(&a.name).copied(),
                        at: now,
                    });
                }
            }
        }
        let build = next_build(state, h);
        // Shrink only our own agents, after a sustained idle interval. Low CPU alone never adds staff.
        let make_build_room = can_make_build_room(h);
        for p in &h.pools {
            let floor = if p.reviewer_staffing_enabled {
                REVIEWER_FLOOR
            } else {
                0
            };
            let reviews = p.review_load();
            // Researchers come and go by `researcher_change` alone.
            for a in p.agents.iter().filter(|a| a.role != RESEARCHER) {
                let reviewer = a.role == "reviewer";
                let excess = if reviewer {
                    reviews.as_ref().is_some_and(|load| {
                        (load.can_retire(floor)
                            && (floor == 0 || keeps_backend_coverage(&p.agents, a)))
                            || (make_build_room && load.can_retire(1))
                    })
                } else {
                    // A Mac too busy to add an agent (idle at or under HIRE_IDLE_CPU) keeps the
                    // one it has: retiring it there only re-adds it at the next quiet reading.
                    // No room at all (no idle CPU, or memory pressure or a full disk, which room reads as
                    // zero) still retires it.
                    p.work_known && (p.ready == 0 || h.count > h.capacity || h.idle <= 0.0)
                };
                if excess
                    && idle_for(a, reviewer)
                    && managed(state, p, a)
                    && !state.kept.contains(&format!("{}:{}", p.project.id, a.name))
                    && state
                        .idle_since
                        .get(&key(&p.project.id, &a.name))
                        .is_some_and(|at| now.saturating_sub(*at) >= IDLE)
                {
                    return Some(Change {
                        project: p.project.id.clone(),
                        host: h.name.clone(),
                        name: a.name.clone(),
                        backend: a.backend.clone()?,
                        hire: false,
                        work: false,
                        reviewer,
                        researcher: false,
                        owner_since: p.owned.get(&a.name).copied(),
                        at: now,
                    });
                }
            }
        }
        if h.count >= h.capacity || h.idle <= HIRE_IDLE_CPU {
            continue;
        }
        // Build and reviewer hires share the capacity check and host cooldown.
        // One action per pass gives a new agent time to start.
        if let Some(p) = build {
            let Some(name) = include_str!("../agent-names.txt")
                .lines()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .find(|n| !p.reserved.contains(&n.to_ascii_lowercase()))
            else {
                continue;
            };
            pass_over(state, h, &p.project.id);
            return Some(hire_change(p, h, name.into(), false, now));
        }

        // Leave the final slot free and keep half the budget for other roles.
        if h.capacity.saturating_sub(h.count) <= 1 || h.reviewers >= h.capacity / 2 {
            continue;
        }
        let review = h
            .pools
            .iter()
            .filter_map(|pool| {
                let load = pool.review_load()?;
                if !pool.reviewer_staffing_enabled
                    || pool.available.is_empty()
                    || !load.needs_reviewer()
                {
                    return None;
                }
                let name = (1..=1000)
                    .map(|n| format!("reviewer{n}"))
                    .find(|n| !pool.reserved.contains(n))?;
                let missing = REVIEWER_FLOOR.saturating_sub(load.idle + load.starting);
                Some((pool, name, (missing, load.waiting)))
            })
            .max_by_key(|(_, _, priority)| *priority);
        if let Some((pool, name, _)) = review {
            return Some(hire_change(pool, h, name, true, now));
        }
    }
    None
}

pub struct Runner {
    dir: PathBuf,
    lock: Mutex<()>,
    inflight: AtomicBool,
}
struct Flight<'a> {
    flag: &'a AtomicBool,
    active: bool,
}
impl Flight<'_> {
    fn finish(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
        self.active = false;
    }
}
impl Drop for Flight<'_> {
    fn drop(&mut self) {
        if self.active {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}

/// Why staffing that is on does nothing right now. Guests never reach these commands (`HOST_ONLY`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pause {
    Stopped,
    Autonomy,
    UnreadableAutonomy,
}

/// The pause Settings names: Stop first, then Autonomy (the gates of `Live::paused` a host sees).
pub fn pause(stopped: bool, dir: &Path) -> Option<Pause> {
    if stopped {
        return Some(Pause::Stopped);
    }
    autonomy_pause(dir)
}

/// Autonomy that asks before medium-risk actions, or can't be read, holds staffing (`Live::paused`).
pub fn autonomy_pause(dir: &Path) -> Option<Pause> {
    match crate::risk::load(dir) {
        Err(_) => Some(Pause::UnreadableAutonomy),
        Ok(r) if r.action_threshold() <= crate::risk::Level::Medium => Some(Pause::Autonomy),
        Ok(_) => None,
    }
}

/// The state Settings shows: a paused staffing says so instead of "waits for ready work".
/// A note the runner left (an uncertain change, a sign-in problem) still wins.
pub fn shown(mut state: State, pause: Option<Pause>) -> State {
    if state.enabled && state.note.is_empty() {
        if let Some(p) = pause {
            state.note = match p {
                Pause::Stopped => "Automatic staffing is on, paused while everything is stopped.",
                Pause::Autonomy => {
                    "Automatic staffing is on, paused: Autonomy asks before medium-risk actions."
                }
                Pause::UnreadableAutonomy => {
                    "Automatic staffing is on, paused: Autonomy settings can't be read."
                }
            }
            .into();
        }
    }
    state
}

impl Runner {
    pub(crate) fn new(dir: &Path) -> Self {
        Self {
            dir: dir.into(),
            lock: Mutex::new(()),
            inflight: AtomicBool::new(false),
        }
    }
    /// The runner of the app as it opens. An install with projects but no file is one an update
    /// switched on: some versions saved none while staffing was off or paused. It is told apart
    /// from a new install now, before anyone can add a project, and saved for later launches.
    pub(crate) fn launch(dir: &Path) -> Self {
        let r = Self::new(dir);
        if !dir.join(FILE).exists() {
            let saved = r.state().and_then(|mut s| {
                s.announce = s.enabled && dir.join("projects.json").exists();
                r.save(&s)
            });
            if let Err(e) = saved {
                crate::applog::write(&format!("Automatic staffing: {e}"));
            }
        }
        r
    }
    pub(crate) fn state(&self) -> Result<State> {
        let saved: Option<State> =
            store::read_json(&self.dir.join(FILE)).map_err(|e| e.to_string())?;
        let existed = saved.is_some();
        let mut s = saved.unwrap_or_default();
        if !s.enabled && !s.chosen {
            s.chosen = self.was_on(&s);
            s.enabled = !s.chosen;
            // Every save starts from this state, so the note is kept with the switch it is about.
            s.announce = existed && s.enabled;
        }
        Ok(s)
    }
    /// The person closed the note that staffing is on by default.
    pub(crate) fn announced(&self) -> Result<()> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        s.announce = false;
        self.save(&s)
    }
    /// Whether staffing was ever on, for a file from before `chosen` was kept: that Yoke saved
    /// `enabled: false` for everyone it kept a researcher for, touched or not. It made any other
    /// change only while on, so one means the person turned it off since. A log that can't be
    /// read counts as one.
    fn was_on(&self, s: &State) -> bool {
        let managed = s.managed.iter().map(|m| &m.change);
        if s.last.iter().chain(managed).any(|c| !c.researcher) {
            return true;
        }
        match std::fs::read_to_string(self.dir.join(LOG)) {
            Ok(log) => log.lines().any(|line| {
                serde_json::from_str::<serde_json::Value>(line)
                    .map_or(true, |v| v["change"]["researcher"] != true)
            }),
            Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        }
    }
    fn save(&self, state: &State) -> Result<()> {
        store::write_json(&self.dir.join(FILE), state).map_err(|e| e.to_string())
    }
    pub(crate) fn set(&self, enabled: bool) -> Result<State> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        s.enabled = enabled;
        s.chosen = true;
        s.announce = false;
        if !enabled && !self.inflight.load(Ordering::SeqCst) {
            s.pending = None;
        }
        self.save(&s)?;
        Ok(s)
    }
    pub(crate) fn keep(&self, kept: BTreeSet<String>) -> Result<()> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        s.kept = kept;
        self.save(&s)
    }
    fn audit(&self, change: &Change, outcome: &str) -> Result<()> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join(LOG))
            .map_err(|e| e.to_string())?;
        writeln!(
            f,
            "{}",
            serde_json::json!({"change":change,"outcome":outcome})
        )
        .map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())
    }
    fn record_outcome(&self, state: &mut State, change: &Change, outcome: &str) -> Result<()> {
        // The state is authoritative for ownership and Undo; try both records even if one fails.
        let saved = self.save(state);
        let audited = self.audit(change, outcome);
        saved?;
        if let Err(error) = audited {
            state
                .note
                .push_str(". The staffing audit log needs checking.");
            let _ = self.save(state);
            crate::applog::write(&format!(
                "Automatic staffing audit could not be written: {error}"
            ));
        }
        Ok(())
    }
    pub(crate) fn tick(&self, world: &dyn World, now: i64) -> Result<()> {
        // Researchers are kept warm with staffing off too; Stop and Autonomy still pause them.
        let s = self.state()?;
        if world.paused() || s.pending.is_some() {
            return Ok(());
        }
        let hosts = world.snapshot(&s)?;
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        if s.pending.is_some() || world.paused() {
            return Ok(());
        }
        if now < s.observed || now.saturating_sub(s.observed) > 120 {
            s.idle_since.clear();
        }
        s.observed = now;
        let all = s.enabled;
        let change = pick_in(&mut s, &hosts, now, all);
        self.save(&s)?;
        drop(_lock);
        if let Some(c) = change {
            self.apply_in(world, &mut s, c, true, None)?;
        }
        Ok(())
    }
    #[cfg(test)]
    fn apply(&self, world: &dyn World, state: &mut State, change: Change) -> Result<bool> {
        self.apply_in(world, state, change, false, None)
    }
    fn apply_in(
        &self,
        world: &dyn World,
        state: &mut State,
        c: Change,
        automatic: bool,
        expected: Option<Change>,
    ) -> Result<bool> {
        {
            let _lock = self.lock.lock().map_err(|e| e.to_string())?;
            let mut current = self.state()?;
            if current.pending.is_some() {
                return Err("A staffing change is in progress or needs checking.".into());
            }
            if automatic
                && ((!current.enabled && !c.researcher)
                    || current
                        .changed
                        .get(&c.host)
                        .is_some_and(|at| c.at.saturating_sub(*at) < COOLDOWN))
            {
                *state = current;
                return Ok(false);
            }
            if expected
                .as_ref()
                .is_some_and(|old| current.last.as_ref() != Some(old))
            {
                return Err("The latest staffing change has changed.".into());
            }
            if automatic
                && !c.hire
                && !c.work
                && current.kept.contains(&format!("{}:{}", c.project, c.name))
            {
                *state = current;
                return Ok(false);
            }
            if world.paused() {
                return Err(
                    "Automatic staffing is paused by Stop or Autonomy, or because this Mac isn't running its projects.".into(),
                );
            }
            current.pending = Some(c.clone());
            current.changed.insert(c.host.clone(), c.at);
            self.save(&current)?;
            if let Err(error) = self.audit(&c, "attempted") {
                current.pending = None;
                current.note =
                    "Staffing did not start because its audit log needs checking.".into();
                self.save(&current)?;
                *state = current;
                return Err(error);
            }
            self.inflight.store(true, Ordering::SeqCst);
            *state = current;
        }
        let mut flight = Flight {
            flag: &self.inflight,
            active: true,
        };
        // Preferences remain writable while a bounded runtime command is in flight.
        let result = world.apply(&c);
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut current = self.state()?;
        if current.pending.as_ref() != Some(&c) {
            current.note="The staffing record changed during a command. Check that agent's swarm before continuing.".into();
            let _ = self.record_outcome(&mut current, &c, "unconfirmed_metadata_changed");
            *state = current;
            flight.finish();
            return Err(
                "The staffing record changed during the command; check its outcome.".into(),
            );
        }
        let (confirmed, outcome) = match result {
            Ok(applied) => {
                if !c.work {
                    current
                        .managed
                        .retain(|m| m.change.project != c.project || m.change.name != c.name);
                    if c.hire {
                        current.managed.push(Managed {
                            change: c.clone(),
                            owner_since: applied.owner_since.unwrap_or(0),
                        });
                    }
                }
                current.note = format!(
                    "{} {} ({})",
                    if c.work {
                        "Queued ready work for"
                    } else if c.hire {
                        "Added"
                    } else {
                        "Retired"
                    },
                    c.name,
                    c.backend
                );
                if applied.follow_up {
                    current
                        .note
                        .push_str(". Assignment or a local record needs checking.");
                }
                if !c.work {
                    current.last = if expected.is_some() {
                        None
                    } else {
                        Some(c.clone())
                    };
                }
                current.pending = None;
                (
                    true,
                    if applied.follow_up {
                        "confirmed_needs_check"
                    } else {
                        "confirmed"
                    }
                    .to_string(),
                )
            }
            Err(ApplyError::Refused(reason)) => {
                current.pending = None;
                if !current.note.contains("needs checking") {
                    current.note =
                        "Staffing skipped because conditions changed; it will check again.".into();
                }
                (false, format!("refused: {reason}"))
            }
            Err(ApplyError::Unknown(error)) => {
                current.note="Staffing stopped. Check this Mac's runtime sign-in and agent list before switching it off and on.".into();
                self.record_outcome(&mut current, &c, "unconfirmed")?;
                *state = current;
                flight.finish();
                return Err(error);
            }
        };
        self.record_outcome(&mut current, &c, &outcome)?;
        *state = current;
        flight.finish();
        Ok(confirmed)
    }
    pub(crate) fn undo(&self, world: &dyn World, now: i64) -> Result<State> {
        let (mut state, original) = {
            let _lock = self.lock.lock().map_err(|e| e.to_string())?;
            let mut state = self.state()?;
            state.enabled = false;
            state.chosen = true;
            state.announce = false;
            self.save(&state)?;
            if state.pending.is_some() {
                return Err(
                    "A staffing change is in progress or needs checking before Undo.".into(),
                );
            }
            let last = state.last.clone().ok_or("No staffing change to undo")?;
            (state, last)
        };
        let mut c = original.clone();
        if c.hire {
            if state.kept.contains(&format!("{}:{}", c.project, c.name)) {
                return Err(
                    "This agent is kept. Turn off Keep before undoing its addition.".into(),
                );
            }
            let hosts = world.snapshot(&state)?;
            let mut pools = hosts.iter().flat_map(|h| &h.pools);
            if pools.any(|p| p.project.id == c.project && p.holding.contains(&c.name)) {
                return Err("A person's message may still wait for that agent. Undo its addition once that is answered or cancelled.".into());
            }
            let safe = hosts.iter().flat_map(|h| &h.pools).any(|p| {
                p.project.id == c.project
                    && p.agents.iter().any(|a| {
                        a.name == c.name && idle_for(a, c.reviewer) && managed(&state, p, a)
                    })
            });
            if !safe {
                return Err(
                    "That agent has work or has changed; it cannot be retired by Undo.".into(),
                );
            }
        }
        c.hire = !c.hire;
        c.owner_since = if c.hire {
            None
        } else {
            state
                .managed
                .iter()
                .find(|m| m.change.project == c.project && m.change.name == c.name)
                .map(|m| m.owner_since)
        };
        c.at = now;
        if !self.apply_in(world, &mut state, c, false, Some(original))? {
            return Err(
                "The undo was refused because conditions changed. Check staffing and try again."
                    .into(),
            );
        }
        Ok(state)
    }
}

pub struct Live<'a> {
    pub b: &'a KitchenBridge,
    pub paused: &'a dyn Fn() -> bool,
}
#[derive(Default)]
pub(crate) struct Applied {
    owner_since: Option<u64>,
    follow_up: bool,
}
#[derive(Debug)]
pub(crate) enum ApplyError {
    Refused(String),
    Unknown(String),
}
fn action_error(error: BridgeError) -> ApplyError {
    if matches!(&error, BridgeError::Invalid(_)) {
        ApplyError::Refused(error.to_string())
    } else {
        ApplyError::Unknown(error.to_string())
    }
}
impl From<String> for ApplyError {
    fn from(s: String) -> Self {
        Self::Refused(s)
    }
}
impl From<&str> for ApplyError {
    fn from(s: &str) -> Self {
        Self::Refused(s.into())
    }
}
/// Names a new agent in `p` can't have, in lower case: its agents' and their display names, its
/// connected sessions', and every project's Concierge and `@project` handle.
fn reserved_names(
    store: &store::Store,
    p: &Project,
    projects: &[Project],
    agents: &[AgentState],
    aliases: &crate::agents::Aliases,
) -> BTreeSet<String> {
    let mut reserved: BTreeSet<_> = agents.iter().map(|a| a.name.to_ascii_lowercase()).collect();
    for p in projects {
        reserved.insert(
            p.name
                .split(|c: char| !c.is_ascii_alphanumeric())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("-")
                .to_ascii_lowercase(),
        );
        reserved.insert(p.chief.to_ascii_lowercase());
    }
    reserved.extend(["sous".into(), "concierge".into()]);
    if let Some(names) = aliases.projects.get(&p.id) {
        reserved.extend(names.values().map(|n| n.to_ascii_lowercase()));
    }
    let sessions = crate::session_members::names(store, &p.id);
    reserved.extend(sessions.iter().map(|s| s.to_ascii_lowercase()));
    reserved
}
pub(crate) trait World {
    fn paused(&self) -> bool;
    fn snapshot(&self, state: &State) -> Result<Vec<Host>>;
    fn apply(&self, change: &Change) -> std::result::Result<Applied, ApplyError>;
}
impl Live<'_> {
    fn readiness_key(&self, p: &Project, kind: &str) -> String {
        format!(
            "{:?}",
            (self.b.store().dir(), &p.kitchen.host, &p.folder, kind)
        )
    }
    fn runtime_ready(&self, p: &Project, backend: &str) -> bool {
        if self.paused() {
            return false;
        }
        cached_readiness(self.readiness_key(p, backend), || {
            let script = format!(
                "set -- {} {} ''\n{}",
                crate::quote::sh_quote(backend),
                crate::quote::sh_quote(&p.folder),
                crate::agents::HIRE_CHECK
            );
            self.b
                .run_script(&p.kitchen.host, &script)
                .is_ok_and(|o| o.success())
        })
    }
    fn work_ready(&self, p: &Project, fresh: bool) -> Result<bool> {
        // A Linear workflow state alone cannot establish an unblocked, claimable task.
        if self.paused()
            || self
                .b
                .store()
                .storage(&p.id)
                .map_err(|e| e.to_string())?
                .tasks
                == crate::storage::Tasks::Linear
        {
            return Ok(false);
        }
        let check = || {
            let script = format!(
                r#"cd {} || exit 1
u=$(git remote get-url origin 2>/dev/null || true)
case "$u" in *github.com*) gh auth status >/dev/null 2>&1 ;; *) exit 0 ;; esac"#,
                crate::quote::sh_quote(&p.folder)
            );
            self.b
                .run_script(&p.kitchen.host, &script)
                .is_ok_and(|o| o.success())
        };
        Ok(if fresh {
            check()
        } else {
            cached_readiness(self.readiness_key(p, "github"), check)
        })
    }
    fn ticket(&self, p: &Project, name: &str) -> crate::bridge::Result<()> {
        let intro = match self.b.store().storage(&p.id)?.tasks {
            crate::storage::Tasks::Beads => "Run bd prime.",
            crate::storage::Tasks::Postgres => {
                "Use the project’s Postgres tracker. Check dependencies before claiming work."
            }
            crate::storage::Tasks::Linear => {
                return Err(crate::bridge::BridgeError::Refused(
                    "Automatic task claims aren’t available for Linear.".into(),
                ))
            }
        };
        let body = format!(
            "{intro} Claim ready, unassigned tasks that do not need a person and are not retros. \
             Read each task, implement and verify it, then continue to the next ready task. \
             If no task is ready, report idle without changing any other agent."
        );
        self.b
            .send_ticket_with(p, name, &body, None, &self.b.host_author())
            .map(|_| ())
    }
}
impl Live<'_> {
    /// Those of `agents`, read just now, that are idle while a person's message waits for them.
    fn holding(&self, p: &Project, agents: &[AgentState]) -> BTreeSet<String> {
        let threads = crate::chat::Threads::new(self.b.store().dir());
        agents
            .iter()
            .filter(|a| idle_for(a, a.role == "reviewer"))
            .filter(|a| threads.holds_message(self.b, p, &a.name))
            .map(|a| a.name.clone())
            .collect()
    }

    /// What staffing reads of each Mac. Without `full` (staffing off: only researchers are
    /// kept), no ready work is read and no GitHub sign-in is checked.
    fn hosts(&self, only_host: Option<&str>, full: bool) -> Result<Vec<Host>> {
        let projects = self
            .b
            .store()
            .load_projects()
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        let me = crate::owners::current(self.b);
        let mut seen_kitchens = BTreeSet::new();
        let owners = crate::owners::load(self.b.store()).map_err(|e| e.to_string())?;
        let aliases = crate::agents::load_aliases(self.b.store()).map_err(|e| e.to_string())?;
        let mut hosts = Vec::new();
        for host in projects
            .iter()
            .filter(|p| only_host.is_none_or(|host| p.kitchen.host == host))
            .map(|p| p.kitchen.host.clone())
            .collect::<BTreeSet<_>>()
        {
            if self.paused() {
                break;
            }
            // Missing metrics or any unreadable running swarm makes this host ineligible, not empty.
            let read = (|| -> Result<Host> {
                let metrics = self
                    .b
                    .run(
                        &host,
                        None,
                        &["/bin/sh".into(), "-c".into(), room_probe()],
                        Duration::from_secs(10),
                    )
                    .map_err(|e| e.to_string())?;
                if !metrics.success() {
                    return Err("Room probe failed".into());
                }
                let v = probe(&metrics.stdout)?;
                let mut h = Host {
                    name: host.clone(),
                    capacity: budget(v[0], v[1]).ok_or("Capacity unavailable")?,
                    idle: room(v),
                    count: 0,
                    reviewers: 0,
                    idle_reviewers: 0,
                    codex: 0,
                    claude: 0,
                    pools: Vec::new(),
                };
                let kept = Reserved::read(self.b, &host).map_err(|e| e.to_string())?;
                let kitchens = self.b.list_kitchens(&host).map_err(|e| e.to_string())?;
                for k in kitchens.into_iter().filter(|k| k.running) {
                    if self.paused() {
                        return Err("Staffing is paused".into());
                    }
                    if !seen_kitchens.insert(k.id.clone()) {
                        return Err("This Mac is already counted under another connection".into());
                    }
                    let text = self
                        .b
                        .kitchen_call(&host, &k.id, &["status"])
                        .map_err(|e| e.to_string())?;
                    let roster = crate::bridge::parse_status(&text).map_err(|e| e.to_string())?;
                    let active: Vec<_> = roster
                        .agents
                        .iter()
                        .filter(|a| a.state != "exited")
                        .collect();
                    h.count += active.len();
                    h.reviewers += active.iter().filter(|a| a.role == "reviewer").count();
                    h.idle_reviewers += active
                        .iter()
                        .filter(|a| {
                            reply_review::reviewer_ready(a)
                                && !kept.has(&roster.kitchen_id, &a.name)
                        })
                        .count();
                    h.codex += active
                        .iter()
                        .filter(|a| a.backend.as_deref() == Some("codex"))
                        .count();
                    h.claude += active
                        .iter()
                        .filter(|a| a.backend.as_deref() == Some("claude"))
                        .count();
                    let matches: Vec<_> = projects
                        .iter()
                        .filter(|p| {
                            p.kitchen.host == host
                                && (p.kitchen.name == k.id || p.kitchen.name == k.name)
                        })
                        .collect();
                    // A shared or undiscovered swarm has no unambiguous work queue, so keep its staff.
                    if matches.len() != 1 {
                        continue;
                    }
                    let p = matches[0];
                    let mut reserved =
                        reserved_names(self.b.store(), p, &projects, &roster.agents, &aliases);
                    // A new agent under a name still kept for one person would be theirs.
                    reserved.extend((kept.names(&roster.kitchen_id)).map(str::to_ascii_lowercase));
                    let (personal, agents): (Vec<_>, Vec<_>) = (roster.agents.into_iter())
                        .partition(|a| kept.has(&roster.kitchen_id, &a.name));
                    let signed_in = full && self.work_ready(p, false)?;
                    let work = if signed_in {
                        match crate::beads::ready_work(self.b, p) {
                            Ok(beads) => Some(ready(&beads)),
                            Err(e) => {
                                crate::applog::write(&format!(
                                    "Automatic staffing could not read ready work for {}: {e}",
                                    p.name
                                ));
                                None
                            }
                        }
                    } else {
                        None
                    };
                    let reviewer_staffing_enabled = !self.b.config().no_ai_enabled;
                    let reviews_known = full && reviewer_staffing_enabled && only_host.is_none();
                    let now = crate::chat::now_ms();
                    // An unreadable log ranks the project last; it never stops its work.
                    let activity = crate::activity::read(self.b.store().dir(), &p.id, now)
                        .unwrap_or_else(|e| {
                            crate::applog::write(&format!(
                                "Automatic staffing could not read activity in {}: {e}",
                                p.name
                            ));
                            Default::default()
                        });
                    let work = work.map(|n| staffable(n, activity.quiet, p.improving));
                    let needs_runtime = work.is_some_and(|n| n > 0)
                        || (reviews_known && ReviewLoad::read(&agents).needs_reviewer())
                        || needs_researcher(&agents);
                    let holding = self.holding(p, &agents);
                    h.pools.push(Pool {
                        holding,
                        personal: personal.into_iter().map(|a| a.name).collect(),
                        project: p.clone(),
                        ready: work.unwrap_or(0),
                        activity: activity.score,
                        work_known: work.is_some(),
                        reviews_known,
                        reviewer_staffing_enabled,
                        agents,
                        owned: owners
                            .projects
                            .get(&p.id)
                            .into_iter()
                            .flat_map(|m| m.iter())
                            .filter(|(_, o)| Some(&o.who) == me.as_ref())
                            .map(|(n, o)| (n.clone(), o.since))
                            .collect(),
                        available: if needs_runtime {
                            ["codex", "claude"]
                                .into_iter()
                                .filter(|backend| self.runtime_ready(p, backend))
                                .map(str::to_string)
                                .collect()
                        } else {
                            BTreeSet::new()
                        },
                        reserved,
                    });
                }
                Ok(h)
            })();
            match read {
                Ok(h) => hosts.push(h),
                Err(e) if !self.paused() => {
                    crate::applog::write(&format!("Automatic staffing skipped {host}: {e}"))
                }
                Err(_) => {}
            }
        }
        Ok(hosts)
    }
}
impl World for Live<'_> {
    fn paused(&self) -> bool {
        (self.paused)() || autonomy_pause(self.b.store().dir()).is_some()
    }

    fn snapshot(&self, state: &State) -> Result<Vec<Host>> {
        self.hosts(None, state.enabled)
    }

    fn apply(&self, c: &Change) -> std::result::Result<Applied, ApplyError> {
        if self.paused() {
            return Err("Staffing is paused".into());
        }
        let p = self
            .b
            .store()
            .get_project(&c.project)
            .map_err(|e| e.to_string())?;
        if p.kitchen.host != c.host {
            return Err("Project moved to another Mac".into());
        }
        if c.work {
            self.check_owner(&p, c)?;
            let roster = crate::reserved::others(self.b, &p).map_err(|e| e.to_string())?;
            if !roster.agents.iter().any(|a| a.name == c.name && free(a)) {
                return Err("Agent is no longer idle".into());
            }
            if self.paused() {
                return Err("Staffing is paused".into());
            }
            self.ticket(&p, &c.name).map_err(action_error)?;
            return Ok(Applied::default());
        }
        if c.hire {
            // Work on a GitHub checkout needs that Mac's own GitHub sign-in; plain folders do not.
            if !c.reviewer && !c.researcher && !self.work_ready(&p, true)? {
                return Err("This Mac needs its GitHub sign-in before taking work.".into());
            }
            if self.paused() {
                return Err("Staffing is paused".into());
            }
            if c.reviewer && self.b.config().no_ai_enabled {
                return Err("Reviewer staffing is paused while AI is disabled".into());
            }
            if c.researcher {
                crate::instructions::keep_role(
                    self.b,
                    &p.kitchen.host,
                    RESEARCHER,
                    "Answers the research questions a project's lead hands it.",
                    RESEARCHER_ROLE,
                )
                .map_err(action_error)?;
            }
            let profile = crate::agents::Profile {
                role: if c.reviewer {
                    Some("reviewer".into())
                } else if c.researcher {
                    Some(RESEARCHER.into())
                } else {
                    None
                },
                ..Default::default()
            };
            let account = hire_login(&c.backend, p.is_local(), || {
                let stop = crate::stop::Stop::load(self.b.store().dir());
                let mover = crate::limit_move::Live {
                    b: self.b,
                    stop: &stop,
                    threads: None,
                };
                crate::limit_move::login_for_new_agent(&mover, crate::limit_move::now_secs())
            });
            let on = account.as_deref();
            match crate::agents::hire(self.b, &p, &c.name, &p.folder, &c.backend, on, &profile)
                .map_err(action_error)?
            {
                crate::agents::Hire::Hired => {}
                crate::agents::Hire::Problem { message, .. } => {
                    return Err(ApplyError::Refused(message))
                }
            }
            // Once hire succeeds, later bookkeeping or ticket failures cannot erase that fact.
            let mut follow_up = crate::owners::hired(
                self.b.store(),
                &p.id,
                &c.name,
                crate::owners::current(self.b),
            )
            .is_err();
            follow_up |= crate::hired_on::hired(self.b.store(), &p.id, &c.name, on).is_err();
            let since = crate::owners::load(self.b.store()).ok().and_then(|owners| {
                owners
                    .projects
                    .get(&p.id)
                    .and_then(|m| m.get(&c.name))
                    .map(|o| o.since)
            });
            follow_up |= since.is_none();
            if !c.reviewer && !c.researcher {
                follow_up |= self.paused() || self.ticket(&p, &c.name).is_err();
            }
            Ok(Applied {
                owner_since: since,
                follow_up,
            })
        } else {
            self.retire(&p, c)
        }
    }
}

impl Live<'_> {
    fn check_owner(&self, p: &Project, c: &Change) -> std::result::Result<(), ApplyError> {
        let owners = crate::owners::load(self.b.store()).map_err(|e| e.to_string())?;
        let owner = owners.projects.get(&p.id).and_then(|m| m.get(&c.name));
        if owner.is_some_and(|o| {
            Some(o.since) == c.owner_since && Some(o.who.clone()) == crate::owners::current(self.b)
        }) {
            Ok(())
        } else {
            Err("That agent's owner has changed".into())
        }
    }

    fn retire(&self, p: &Project, c: &Change) -> std::result::Result<Applied, ApplyError> {
        let try_retire = |host_checked_at| {
            if c.reviewer {
                reply_review::try_dispatch(self.b, p, || self.retire_if_idle(p, c, host_checked_at))
                    .unwrap_or_else(|| Err("Reviewer dispatch is busy. Try again shortly.".into()))
            } else {
                self.retire_if_idle(p, c, host_checked_at)
            }
        };
        if let Some(applied) = try_retire(None)? {
            return Ok(applied);
        }

        // Consult the host outside the dispatch lock. Recheck the donor's queue and
        // ownership under the lock, and discard an outdated capacity observation.
        let sampled_at = Instant::now();
        if self
            .hosts(Some(&c.host), true)?
            .iter()
            .any(can_make_build_room)
        {
            if let Some(applied) = try_retire(Some(sampled_at))? {
                return Ok(applied);
            }
        }
        Err("The reviewer is needed in the pool".into())
    }

    fn retire_if_idle(
        &self,
        p: &Project,
        c: &Change,
        host_checked_at: Option<Instant>,
    ) -> std::result::Result<Option<Applied>, ApplyError> {
        self.check_owner(p, c)?;
        let roster = crate::reserved::others(self.b, p).map_err(|e| e.to_string())?;
        let Some(agent) = roster
            .agents
            .iter()
            .find(|a| a.name == c.name && idle_for(a, c.reviewer))
        else {
            return Err("Agent is no longer idle".into());
        };
        if self.paused() {
            return Err("Staffing is paused".into());
        }
        let latest: State = store::read_json(&self.b.store().dir().join(FILE))
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        if latest.kept.contains(&format!("{}:{}", p.id, c.name)) {
            return Err("That agent is kept".into());
        }
        // Undo switches staffing off before explicitly retiring a managed agent.
        if c.reviewer && latest.enabled {
            let floor = if self.b.config().no_ai_enabled {
                0
            } else {
                REVIEWER_FLOOR
            };
            let load = ReviewLoad::read(&roster.agents);
            let extra = load.can_retire(floor)
                && (floor == 0 || keeps_backend_coverage(&roster.agents, agent));
            if !extra {
                if !load.can_retire(1) {
                    return Err("The reviewer is needed in the pool".into());
                }
                if !host_checked_at.is_some_and(|at| at.elapsed() < Duration::from_secs(20)) {
                    return Ok(None);
                }
            }
        }
        if crate::chat::Threads::new(self.b.store().dir()).holds_message(self.b, p, &c.name) {
            return Err("A person's message still waits for that agent".into());
        }
        if self.paused() {
            return Err("Staffing is paused".into());
        }
        // Keep can change while the app reads the current review queue or asks another swarm.
        if is_kept(self.b.store().dir(), &p.id, &c.name).map_err(|e| e.to_string())? {
            return Err("That agent is kept".into());
        }
        crate::agents::check_idle(self.b, p, &c.name).map_err(action_error)?;
        let held = || self.paused() || may_be_kept(self.b.store().dir(), &p.id, &c.name);
        if !crate::agents::clock_out_idle(self.b, p, &c.name, &held).map_err(action_error)? {
            return Err("That agent isn't idle or is kept, or staffing is paused".into());
        }
        Ok(Some(Applied {
            owner_since: None,
            follow_up: crate::owners::retired(self.b.store(), &p.id, &c.name).is_err(),
        }))
    }
}

/// The saved login a new agent starts on: for a Claude agent on this Mac, the one `pick` names
/// ([`crate::limit_move::login_for_new_agent`]); `None`, this Mac's own login, for any other.
/// Saved logins are for agents on this Mac, and Codex agents all use this Mac's Codex login.
fn hire_login(backend: &str, local: bool, pick: impl FnOnce() -> Option<String>) -> Option<String> {
    (backend == "claude" && local).then(pick).flatten()
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_a_claude_agent_on_this_mac_starts_on_a_saved_login() {
        let pick = || Some("spare".to_string());
        assert_eq!(
            super::hire_login("claude", true, pick).as_deref(),
            Some("spare")
        );
        assert_eq!(super::hire_login("codex", true, pick), None);
        assert_eq!(super::hire_login("claude", false, pick), None);
        assert_eq!(super::hire_login("claude", true, || None), None);
    }

    use super::*;

    #[test]
    fn another_agent_fits_only_under_the_budget_staffing_adds_by() {
        // 18 cores and 128 GiB: a budget of 18 agents. Free memory %, then idle CPU %, then
        // 100 GiB free on a disk whose floor is 20 GiB.
        let mac = |memory: f64, idle: f64| format!("18 137438953472 {memory} {idle}\n100 20\n");
        assert_eq!(room_for_one(&mac(50.0, 40.0), 17), Some(true));
        assert_eq!(
            room_for_one(&mac(50.0, 40.0), 18),
            Some(false),
            "at its budget"
        );
        assert_eq!(room_for_one(&mac(50.0, 40.0), 30), Some(false));
        assert_eq!(
            room_for_one(&mac(50.0, 10.0), 0),
            Some(false),
            "CPU over 85% busy"
        );
        assert_eq!(
            room_for_one(&mac(20.0, 40.0), 0),
            Some(false),
            "memory under the floor"
        );
        assert_eq!(
            room_for_one("18 137438953472 50\n", 0),
            None,
            "no CPU sample"
        );
        assert_eq!(
            room_for_one("18 137438953472 50 40\n", 0),
            None,
            "no free-disk reading"
        );
        assert_eq!(room_for_one("", 0), None);
    }

    #[test]
    fn staffing_wants_the_free_disk_a_claim_wants() {
        let mac = |free: u32, floor: u32| format!("18 137438953472 50 40\n{free} {floor}\n");
        assert_eq!(
            room_for_one(&mac(19, 20), 0),
            Some(false),
            "under the floor"
        );
        assert_eq!(room_for_one(&mac(20, 20), 0), Some(true), "at the floor");
        assert_eq!(
            room_for_one(&mac(2, 0), 0),
            Some(true),
            "a floor of 0 is no limit"
        );
        assert_eq!(
            room_for_one(&mac(30, 50), 0),
            Some(false),
            "the Mac's own floor"
        );
        // A full disk reads as no idle CPU, as memory pressure does, so nothing is added.
        assert_eq!(room(probe(&mac(5, 20)).unwrap()), 0.0);
        assert_eq!(room(probe(&mac(25, 20)).unwrap()), 40.0);
    }

    /// The staffing probe run in a shell, with `df` answering `df_out` and the floor set to
    /// `floor` (unset when None). Its free-disk line, or None when it printed none.
    fn disk_line(df_out: &str, floor: Option<&str>) -> Option<String> {
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let script = format!(
            "df() {{ [ \"$1\" = -Pk ] && [ \"$2\" = \"$HOME\" ] && printf %s {}; }}\n{DISK_PROBE}",
            crate::quote::sh_quote(df_out)
        );
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-eu", "-s"])
            .env("HOME", "/Users/someone")
            .env_remove("YOKE_CARGO_MIN_FREE_GIB")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if let Some(f) = floor {
            cmd.env("YOKE_CARGO_MIN_FREE_GIB", f);
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(script.as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        (!text.trim().is_empty()).then(|| text.trim().to_string())
    }

    #[test]
    fn the_whole_staffing_probe_gives_the_six_numbers_staffing_reads() {
        use std::process::Command;
        let script = room_probe()
            .replace(
                "sysctl -n hw.logicalcpu hw.memsize kern.memorystatus_level",
                "printf '8\\n34359738368\\n75\\n'",
            )
            .replace(
                "/usr/sbin/iostat -n 0 -c 2 -w 1",
                "printf ' us sy id\\n 5 5 90\\n 5 5 40\\n'",
            );
        assert!(!script.contains("sysctl -n") && !script.contains("/usr/sbin/iostat"));
        let df = "df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk3s5 1 1 31457280 84%% /\\n'; }\n";
        let run = |home: Option<&str>| {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", &format!("{df}{script}")])
                .env_remove("YOKE_CARGO_MIN_FREE_GIB");
            match home {
                Some(h) => cmd.env("HOME", h),
                None => cmd.env_remove("HOME"),
            };
            String::from_utf8(cmd.output().unwrap().stdout).unwrap()
        };
        assert_eq!(
            probe(&run(Some("/Users/someone"))),
            Ok([8.0, 34359738368.0, 75.0, 40.0, 30.0, 20.0])
        );
        // No home folder to read the disk of: incomplete, so the Mac is unknown, not roomy.
        assert!(probe(&run(None)).is_err());
    }

    #[test]
    fn the_probe_reads_free_disk_on_the_home_disk_and_the_claims_floor() {
        // 100 GiB free, on a mount whose name has a space in it.
        let df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
/dev/disk3s5 7811034400 6459051424 104857600 84% /Volumes/Macintosh HD\n";
        assert_eq!(disk_line(df, None).as_deref(), Some("100 20"));
        assert_eq!(disk_line(df, Some("0")).as_deref(), Some("100 0"));
        assert_eq!(disk_line(df, Some("50")).as_deref(), Some("100 50"));
        // Not a whole number: the claim's default, as preamble.rs reads it.
        assert_eq!(disk_line(df, Some("lots")).as_deref(), Some("100 20"));
        assert_eq!(disk_line(df, Some("")).as_deref(), Some("100 20"));
        // No Available figure: nothing, so the probe is incomplete and the Mac unknown.
        assert_eq!(disk_line("df: /Users/someone: No such file\n", None), None);
    }

    struct Fake {
        paused: std::cell::Cell<bool>,
        fail: bool,
        calls: std::cell::RefCell<Vec<Change>>,
    }
    impl World for Fake {
        fn paused(&self) -> bool {
            self.paused.get()
        }
        fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
            Ok(vec![host()])
        }
        fn apply(&self, c: &Change) -> std::result::Result<Applied, ApplyError> {
            self.calls.borrow_mut().push(c.clone());
            if self.fail {
                Err(ApplyError::Unknown("uncertain".into()))
            } else {
                Ok(Applied {
                    owner_since: Some(42),
                    follow_up: false,
                })
            }
        }
    }
    #[test]
    fn settings_says_why_staffing_that_is_on_is_paused() {
        let on = State {
            enabled: true,
            ..State::default()
        };
        assert_eq!(shown(on.clone(), None).note, "");
        assert!(shown(on.clone(), Some(Pause::Stopped))
            .note
            .contains("everything is stopped"));
        assert!(shown(on.clone(), Some(Pause::Autonomy))
            .note
            .contains("Autonomy asks before medium-risk"));
        assert!(shown(on.clone(), Some(Pause::UnreadableAutonomy))
            .note
            .contains("can't be read"));
        // Off says nothing about a pause, and a note the runner left still wins.
        assert_eq!(shown(State::default(), Some(Pause::Stopped)).note, "");
        let noted = State {
            note: "Staffing stopped. Check this Mac.".into(),
            ..on
        };
        assert_eq!(
            shown(noted, Some(Pause::Autonomy)).note,
            "Staffing stopped. Check this Mac."
        );
    }
    #[test]
    fn stop_then_autonomy_pause_staffing() {
        let dir = tempfile::tempdir().unwrap();
        // Shipped default: merges ask at Medium, so the profile is Teammate and actions ask at High.
        assert_eq!(pause(false, dir.path()), None);
        assert_eq!(pause(true, dir.path()), Some(Pause::Stopped));
        for (level, paused) in [
            (crate::risk::Autonomy::Intern, true),
            (crate::risk::Autonomy::Apprentice, true),
            (crate::risk::Autonomy::Teammate, false),
            (crate::risk::Autonomy::Yolo, false),
        ] {
            let d = crate::risk::Definitions {
                autonomy: Some(level),
                ..crate::risk::Definitions::default()
            };
            crate::risk::save(dir.path(), &d).unwrap();
            let want = paused.then_some(Pause::Autonomy);
            assert_eq!(pause(false, dir.path()), want, "{level:?}");
            assert_eq!(
                pause(true, dir.path()),
                Some(Pause::Stopped),
                "Stop is named first"
            );
        }
        std::fs::write(dir.path().join("risk-levels.json"), "not json").unwrap();
        assert_eq!(pause(false, dir.path()), Some(Pause::UnreadableAutonomy));
    }
    #[test]
    fn stopped_disabled_and_unknown_outcomes_never_start_or_retry_staffing() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: true,
            calls: Default::default(),
        };
        r.set(false).unwrap();
        r.tick(&w, 100).unwrap();
        assert!(w.calls.borrow().is_empty());
        r.set(true).unwrap();
        w.paused.set(true);
        r.tick(&w, 100).unwrap();
        assert!(w.calls.borrow().is_empty());
        w.paused.set(false);
        assert!(r.tick(&w, 100).is_err());
        assert_eq!(w.calls.borrow().len(), 1);
        r.tick(&w, 1000).unwrap();
        assert_eq!(w.calls.borrow().len(), 1);
        assert!(r.state().unwrap().pending.is_some());
        assert!(
            std::fs::read_to_string(d.path().join("autoscaler-actions.jsonl"))
                .unwrap()
                .contains("unconfirmed")
        );
    }
    #[test]
    fn confirmed_hire_is_logged_and_cooldown_survives_restart() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(true).unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        r.tick(&w, 100).unwrap();
        let s = r.state().unwrap();
        assert!(s.pending.is_none());
        assert_eq!(s.managed.len(), 1);
        assert!(s.last.unwrap().hire);
        Runner::new(d.path()).tick(&w, 200).unwrap();
        assert_eq!(w.calls.borrow().len(), 1);
        let log = std::fs::read_to_string(d.path().join("autoscaler-actions.jsonl")).unwrap();
        assert!(log.contains("attempted") && log.contains("confirmed"));
    }
    #[test]
    fn ready_work_reuses_only_a_managed_idle_agent_and_preserves_undo() {
        let mut h = host();
        let mut s = State::default();
        track(&mut s, &mut h.pools[0]);
        let c = pick(&mut s, &[h.clone_for_test()], 100).unwrap();
        assert!(c.work);
        assert!(!c.hire);
        assert_eq!(c.name, "Atlas");
        assert_eq!(c.owner_since, Some(42));
        h.idle = 10.0;
        assert!(pick(&mut s, &[h], 101).is_none());
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let previous = s.managed[0].change.clone();
        s.last = Some(previous.clone());
        r.save(&s).unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        r.apply(&w, &mut s, c).unwrap();
        assert_eq!(s.last, Some(previous));
        assert_eq!(s.managed.len(), 1);
        assert!(s.note.contains("Queued ready work"));
    }
    #[test]
    fn unavailable_runtime_is_skipped_and_an_available_other_vendor_can_work() {
        let mut h = host();
        h.pools[0].available = BTreeSet::from(["claude".into()]);
        assert_eq!(
            pick(&mut State::default(), &[h.clone_for_test()], 0)
                .unwrap()
                .backend,
            "claude"
        );
        h.pools[0].available.clear();
        assert!(pick(&mut State::default(), &[h], 0).is_none());
    }
    #[test]
    fn undo_turns_staffing_off_even_when_a_busy_agent_or_stop_prevents_it() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let mut s = r.set(true).unwrap();
        s.last = Some(pick(&mut State::default(), &[host()], 0).unwrap());
        r.save(&s).unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        assert!(r.undo(&w, 100).is_err());
        assert!(!r.state().unwrap().enabled);
        assert!(w.calls.borrow().is_empty());
        s.last.as_mut().unwrap().hire = false;
        r.save(&s).unwrap();
        w.paused.set(true);
        assert!(r.undo(&w, 100).is_err());
        assert!(w.calls.borrow().is_empty());
        w.paused.set(false);
        let s = r.undo(&w, 100).unwrap();
        assert!(!s.enabled);
        assert!(s.last.is_none());
        assert!(w.calls.borrow()[0].hire);
    }
    #[test]
    fn keep_prevents_scaler_retirement_and_the_setting_survives_restart() {
        let mut h = host();
        h.pools[0].ready = 0;
        let mut s = State::default();
        track(&mut s, &mut h.pools[0]);
        s.idle_since.insert(key("p", "Atlas"), 0);
        s.kept.insert("p:Atlas".into());
        assert!(pick(&mut s, &[h], 1000).is_none());
        let d = tempfile::tempdir().unwrap();
        Runner::new(d.path()).keep(s.kept).unwrap();
        assert!(Runner::new(d.path())
            .state()
            .unwrap()
            .kept
            .contains("p:Atlas"));
    }
    #[test]
    fn retirement_roundtrips_through_a_fake_remote_cli_and_records_the_confirmed_action() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "Atlas",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since = crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["Atlas"].since;
        let c = Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        let r = Runner::new(rig.bridge.store().dir());
        let mut s = State::default();
        s.managed.push(Managed {
            change: c.clone(),
            owner_since: since,
        });
        r.apply(
            &Live {
                b: &rig.bridge,
                paused: &|| false,
            },
            &mut s,
            c,
        )
        .unwrap();
        assert!(rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "clock-out")));
        assert!(s.managed.is_empty());
        assert!(!r.state().unwrap().last.unwrap().hire);
        assert!(
            std::fs::read_to_string(rig.bridge.store().dir().join("autoscaler-actions.jsonl"))
                .unwrap()
                .contains("confirmed")
        );
    }
    #[test]
    fn a_known_busy_refusal_does_not_leave_an_unknown_pending_action() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"busy","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "Atlas",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since = crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["Atlas"].since;
        let c = Change {
            project: p.id,
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        let r = Runner::new(rig.bridge.store().dir());
        r.apply(
            &Live {
                b: &rig.bridge,
                paused: &|| false,
            },
            &mut State::default(),
            c,
        )
        .unwrap();
        assert!(r.state().unwrap().pending.is_none());
        assert!(!rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "clock-out")));
    }
    #[test]
    fn staffing_keeps_an_idle_agent_whose_joined_message_still_waits() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"},{"name":"Birch","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        let dir = rig.bridge.store().dir();
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "Atlas",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since = crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["Atlas"].since;
        let c = Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        let entry = serde_json::from_value(serde_json::json!({
            "id": "m2", "thread": p.id, "project": p.id, "agent": "Atlas", "ticket": "t0",
            "at": crate::chat::now_ms(), "body": "Fix the map"
        }));
        crate::waiting::keep(dir, entry.unwrap()).unwrap();
        // The planner sees it in what staffing reads of the Mac, here with a stand-in room reading.
        let ssh = rig.dir.path().join("ssh");
        let script = std::fs::read_to_string(&ssh).unwrap();
        let host = "host=\"$1\"\n";
        assert_eq!(script.matches(host).count(), 1);
        let room = format!(
            "{host}case \"$*\" in *kern.memorystatus_level*) echo '18 137438953472 50 40 100 20'; exit 0 ;; esac\n"
        );
        std::fs::write(&ssh, script.replacen(host, &room, 1)).unwrap();
        let hosts = live.snapshot(&State::default()).unwrap();
        let [Host { pools, .. }] = &hosts[..] else {
            panic!("the Mac wasn't read")
        };
        assert_eq!(pools[0].agents.len(), 2);
        assert_eq!(pools[0].holding, BTreeSet::from(["Atlas".to_string()]));
        assert!(
            matches!(live.apply(&c), Err(ApplyError::Refused(reason)) if reason == "A person's message still waits for that agent")
        );
        assert!(!rig.calls().iter().any(|args| args[0] == "clock-out"));
        std::fs::remove_file(dir.join("waiting-messages.json")).unwrap();
        assert!(live.apply(&c).is_ok());
        assert!(rig.calls().iter().any(|args| args[0] == "clock-out"));
    }
    #[test]
    fn staffing_leaves_an_agent_reserved_for_one_person_out_of_shared_work() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"},{"name":"Birch","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        let store = rig.bridge.store();
        crate::owners::hired(store, &p.id, "Atlas", crate::owners::current(&rig.bridge)).unwrap();
        let since = crate::owners::load(store).unwrap().projects[&p.id]["Atlas"].since;
        let change = |work| Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        // A stand-in reading of a Mac with room.
        let ssh = rig.dir.path().join("ssh");
        let script = std::fs::read_to_string(&ssh).unwrap();
        let host = "host=\"$1\"\n";
        assert_eq!(script.matches(host).count(), 1);
        let room = format!(
            "{host}case \"$*\" in *kern.memorystatus_level*) echo '18 137438953472 50 40 100 20'; exit 0 ;; esac\n"
        );
        std::fs::write(&ssh, script.replacen(host, &room, 1)).unwrap();

        let dir = rig.dir.path().join(".yoke/reserved");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("i1.Atlas"), "m1").unwrap();
        // Kept for one person, and no longer in the swarm; the other swarm's is no matter here.
        std::fs::write(dir.join("i1.Cedar"), "m1").unwrap();
        std::fs::write(dir.join("i2.Fern"), "m1").unwrap();
        let mut hosts = live.snapshot(&State::default()).unwrap();
        assert_eq!(hosts[0].count, 2, "it still takes room on its Mac");
        let pool = &mut hosts[0].pools[0];
        let shared: Vec<_> = pool.agents.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(shared, ["Birch"]);
        assert!(
            pool.reserved.contains("atlas"),
            "no new agent gets its name"
        );
        assert!(pool.reserved.contains("cedar") && !pool.reserved.contains("fern"));
        // Two tasks and one agent to take them, so another is wanted.
        pool.ready = 2;
        assert_eq!(pool.unmet_builds(), 1);
        // Yoke still knows it added this one, for when it is given back.
        let mut state = State::default();
        state.managed.push(Managed {
            change: change(false),
            owner_since: since,
        });
        pick(&mut state, &hosts, 1000 + 10 * COOLDOWN);
        assert_eq!(state.managed.len(), 1);
        for work in [true, false] {
            assert!(
                matches!(live.apply(&change(work)), Err(ApplyError::Refused(why)) if why == "Agent is no longer idle"),
                "work {work}"
            );
        }

        // A file where the folder goes: who is reserved can't be read, so the Mac's staff stay as they are.
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&dir, "").unwrap();
        assert!(live.snapshot(&State::default()).unwrap().is_empty());
        for work in [true, false] {
            assert!(
                matches!(live.apply(&change(work)), Err(ApplyError::Refused(why)) if why.contains("can't be read")),
                "work {work}"
            );
        }
        assert!(!(rig.calls().iter()).any(|args| args[0] == "clock-out" || args[0] == "ticket"));

        // One of that name in another swarm isn't this one.
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("i2.Atlas"), "m1").unwrap();
        assert!(live.apply(&change(false)).is_ok());
        assert!(rig.calls().iter().any(|args| args[0] == "clock-out"));
    }
    #[test]
    fn a_reviewer_reserved_for_one_person_is_not_a_spare_one_when_another_is_retired() {
        let reviewer = |name: &str| {
            format!(
                r#"{{"name":"{name}","role":"reviewer","state":"idle","queued":0,"backend":"claude"}}"#
            )
        };
        let all = ["reviewer1", "reviewer2", "reviewer3"]
            .map(reviewer)
            .join(",");
        let rig = crate::bridge::tests::Rig::with_status(&format!(
            r#"{{"kitchen_id":"i1","agents":[{all}]}}"#
        ));
        let p = rig.project("box", "chef", "/work/chef");
        let store = rig.bridge.store();
        let me = crate::owners::current(&rig.bridge);
        crate::owners::hired(store, &p.id, "reviewer1", me).unwrap();
        let on = State {
            enabled: true,
            ..State::default()
        };
        store::write_json(&store.dir().join(FILE), &on).unwrap();
        let c = Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "reviewer1".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: true,
            researcher: false,
            owner_since: Some(
                crate::owners::load(store).unwrap().projects[&p.id]["reviewer1"].since,
            ),
            at: 1000,
        };
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        let dir = rig.dir.path().join(".yoke/reserved");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("i1.reviewer3"), "m1").unwrap();
        assert!(
            matches!(live.apply(&c), Err(ApplyError::Refused(why)) if why == "The reviewer is needed in the pool")
        );
        assert!(!rig.calls().iter().any(|args| args[0] == "clock-out"));
        std::fs::remove_file(dir.join("i1.reviewer3")).unwrap();
        assert!(live.apply(&c).is_ok());
    }
    #[test]
    fn a_stop_or_keep_while_another_swarm_is_asked_about_a_message_keeps_the_agent() {
        for (keep, said) in [(false, "Staffing is paused"), (true, "That agent is kept")] {
            let rig = crate::bridge::tests::Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
            );
            let p = rig.project("box", "chef", "/work/chef");
            let other = rig.project("box", "other", "/work/other");
            let dir = rig.bridge.store().dir();
            let owner = crate::owners::current(&rig.bridge);
            crate::owners::hired(rig.bridge.store(), &p.id, "Atlas", owner).unwrap();
            let owners = crate::owners::load(rig.bridge.store()).unwrap();
            let c = Change {
                project: p.id.clone(),
                host: "box".into(),
                name: "Atlas".into(),
                backend: "claude".into(),
                hire: false,
                work: false,
                reviewer: false,
                researcher: false,
                owner_since: Some(owners.projects[&p.id]["Atlas"].since),
                at: 1000,
            };
            let entry = serde_json::from_value(serde_json::json!({
                "id": "m2", "thread": p.id, "project": other.id, "agent": "Atlas", "ticket": "t0",
                "at": crate::chat::now_ms(), "body": "Fix the map"
            }));
            crate::waiting::keep(dir, entry.unwrap()).unwrap();
            let kept = State {
                kept: BTreeSet::from([format!("{}:Atlas", p.id)]),
                ..State::default()
            };
            let asked = rig.dir.path().join("asked");
            let press = if keep {
                store::write_json(&rig.dir.path().join("kept.json"), &kept).unwrap();
                format!(
                    "cp \"$(dirname \"$0\")/kept.json\" '{}'; ",
                    dir.join(FILE).display()
                )
            } else {
                String::new()
            };
            rig.kitchen_cases(&format!(
                r#"  status) case "$*" in
    *other*) : > '{}'; {press}echo '{{"kitchen_id":"i2","agents":[]}}' ;;
    *) exit 99 ;;
  esac ;;"#,
                asked.display()
            ));
            let paused = || !keep && asked.exists();
            let live = Live {
                b: &rig.bridge,
                paused: &paused,
            };
            let refused = live.apply(&c);
            assert!(asked.exists(), "the other swarm was asked");
            assert!(matches!(refused, Err(ApplyError::Refused(ref why)) if why == said));
            assert!(!rig.calls().iter().any(|args| args[0] == "clock-out"));
        }
    }
    #[test]
    fn a_stop_or_keep_after_an_older_kitchen_refused_the_idle_check_keeps_the_agent() {
        for (keep, stop) in [(false, true), (true, false), (false, false)] {
            let rig = crate::bridge::tests::Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
            );
            let p = rig.project("box", "chef", "/work/chef");
            let dir = rig.bridge.store().dir();
            let owner = crate::owners::current(&rig.bridge);
            crate::owners::hired(rig.bridge.store(), &p.id, "Atlas", owner).unwrap();
            let owners = crate::owners::load(rig.bridge.store()).unwrap();
            let kept = State {
                kept: BTreeSet::from([format!("{}:Atlas", p.id)]),
                ..State::default()
            };
            store::write_json(&rig.dir.path().join("kept.json"), &kept).unwrap();
            let asked = rig.dir.path().join("asked");
            let press = if keep {
                let from = rig.dir.path().join("kept.json");
                format!("cp '{}' '{}'; ", from.display(), dir.join(FILE).display())
            } else {
                String::new()
            };
            rig.kitchen_cases(&format!(
                r#"  clock-out) case "$*" in *--idle-only*) : > '{}'; {press}echo "ERR_USAGE error: unexpected argument '--idle-only' found" >&2; exit 1 ;; esac ;;"#,
                asked.display()
            ));
            let paused = || stop && asked.exists();
            let live = Live {
                b: &rig.bridge,
                paused: &paused,
            };
            let applied = live.apply(&Change {
                project: p.id.clone(),
                host: "box".into(),
                name: "Atlas".into(),
                backend: "claude".into(),
                hire: false,
                work: false,
                reviewer: false,
                researcher: false,
                owner_since: Some(owners.projects[&p.id]["Atlas"].since),
                at: 1000,
            });
            assert!(asked.exists(), "the idle check was asked for");
            let tries = rig.calls().iter().filter(|c| c[0] == "clock-out").count();
            if keep || stop {
                assert!(matches!(applied, Err(ApplyError::Refused(_))));
                assert_eq!(tries, 1);
            } else {
                assert!(applied.is_ok());
                assert_eq!(tries, 2);
            }
        }
    }
    #[test]
    fn a_late_idle_only_refusal_leaves_the_agent_managed() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        std::fs::write(
            rig.dir.path().join("clock-out-refused"),
            "Warning from the remote shell\nERR_KITCHEN not_idle: cook Atlas is not idle or has unfinished work\n",
        )
        .unwrap();
        let p = rig.project("box", "chef", "/work/chef");
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "Atlas",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since = crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["Atlas"].since;
        let c = Change {
            project: p.id,
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        let r = Runner::new(rig.bridge.store().dir());
        let mut s = State {
            enabled: true,
            ..State::default()
        };
        s.managed.push(Managed {
            change: c.clone(),
            owner_since: since,
        });
        r.save(&s).unwrap();
        let world = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        let retired = r.apply_in(&world, &mut s, c.clone(), true, None).unwrap();
        assert!(!retired);
        assert!(!r
            .apply_in(&world, &mut s, Change { at: c.at + 60, ..c }, true, None)
            .unwrap());
        assert!(r.state().unwrap().pending.is_none());
        assert_eq!(s.managed.len(), 1);
        let calls = rig.calls();
        assert_eq!(
            calls.iter().filter(|args| args[0] == "clock-out").count(),
            1
        );
        assert_eq!(
            calls.last().unwrap(),
            &[
                "clock-out",
                "--kitchen",
                "chef",
                "--idle-only",
                "--",
                "Atlas"
            ]
        );
    }
    #[test]
    fn switching_off_does_not_wait_for_a_remote_snapshot() {
        struct Waiting {
            began: std::sync::mpsc::Sender<()>,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl World for Waiting {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                self.began.send(()).unwrap();
                self.release.recv().unwrap();
                Ok(vec![host()])
            }
            fn apply(&self, _: &Change) -> std::result::Result<Applied, ApplyError> {
                panic!("Off must be rechecked after the snapshot")
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = std::sync::Arc::new(Runner::new(d.path()));
        r.set(true).unwrap();
        let (began, seen) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let runner = std::sync::Arc::clone(&r);
        let tick = std::thread::spawn(move || {
            runner.tick(
                &Waiting {
                    began,
                    release: wait,
                },
                100,
            )
        });
        seen.recv_timeout(Duration::from_secs(5)).unwrap();
        let (done, observed) = std::sync::mpsc::channel();
        let runner = std::sync::Arc::clone(&r);
        let setter = std::thread::spawn(move || {
            let result = runner.set(false);
            done.send(result.is_ok()).unwrap();
        });
        let immediate = observed.recv_timeout(Duration::from_secs(2)).ok();
        release.send(()).unwrap();
        setter.join().unwrap();
        let result = tick.join();
        assert_eq!(
            immediate,
            Some(true),
            "Off was blocked by a remote snapshot"
        );
        result.unwrap().unwrap();
        assert!(!r.state().unwrap().enabled);
    }
    #[test]
    fn a_confirmed_hire_remains_managed_and_undoable_when_its_ticket_needs_retry() {
        struct Partial {
            calls: std::cell::RefCell<Vec<Change>>,
        }
        impl World for Partial {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                let mut h = host();
                if let Some(c) = self.calls.borrow().first() {
                    h.pools[0].agents.push(agent(&c.name, &c.backend));
                    h.pools[0].owned.insert(c.name.clone(), 42);
                }
                Ok(vec![h])
            }
            fn apply(&self, c: &Change) -> std::result::Result<Applied, ApplyError> {
                self.calls.borrow_mut().push(c.clone());
                Ok(Applied {
                    owner_since: if c.hire { Some(42) } else { None },
                    follow_up: c.hire,
                })
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(true).unwrap();
        let w = Partial {
            calls: Default::default(),
        };
        r.tick(&w, 100).unwrap();
        let s = r.state().unwrap();
        assert!(s.pending.is_none());
        assert_eq!(s.managed.len(), 1);
        assert!(s.last.unwrap().hire);
        assert!(s.note.contains("needs checking"));
        let s = r.undo(&w, 200).unwrap();
        assert!(!s.enabled);
        assert!(s.last.is_none());
        assert_eq!(w.calls.borrow().len(), 2);
        assert!(!w.calls.borrow()[1].hire);
    }
    #[test]
    fn a_replaced_or_absent_agent_loses_its_stale_staffing_record() {
        let mut s = State::default();
        let mut h = host();
        track(&mut s, &mut h.pools[0]);
        h.pools[0].owned.insert("Atlas".into(), 43);
        pick(&mut s, &[h.clone_for_test()], 100);
        assert!(s.managed.is_empty());
        track(&mut s, &mut h.pools[0]);
        h.pools[0].agents.clear();
        pick(&mut s, &[h], 400);
        assert!(s.managed.is_empty());
    }
    #[test]
    fn readiness_checks_are_cached_for_five_minutes_without_holding_the_cache_lock() {
        let d = tempfile::tempdir().unwrap();
        let key = d.path().display().to_string();
        let calls = std::cell::Cell::new(0);
        assert!(cached_readiness(key.clone(), || {
            calls.set(calls.get() + 1);
            true
        }));
        assert!(cached_readiness(key.clone(), || panic!(
            "readiness should be cached"
        )));
        READINESS.lock().unwrap().insert(
            key.clone(),
            (Instant::now() - Duration::from_secs(301), false),
        );
        assert!(cached_readiness(key, || {
            calls.set(calls.get() + 1);
            true
        }));
        assert_eq!(calls.get(), 2);
    }
    #[test]
    fn live_hire_keeps_its_record_when_the_fake_remote_ticket_fails() {
        use std::os::unix::fs::PermissionsExt;
        let rig = crate::bridge::tests::Rig::new();
        let codex = rig.dir.path().join("codex");
        std::fs::write(&codex, "#!/bin/sh\nprintf 'Logged in\\n'\n").unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(rig.dir.path().join("ticket-fails"), "temporary refusal").unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let c = Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "Finch".into(),
            backend: "codex".into(),
            hire: true,
            work: false,
            reviewer: false,
            researcher: false,
            owner_since: None,
            at: 1000,
        };
        let r = Runner::new(rig.bridge.store().dir());
        r.apply(
            &Live {
                b: &rig.bridge,
                paused: &|| false,
            },
            &mut State::default(),
            c,
        )
        .unwrap();
        let s = r.state().unwrap();
        assert!(s.pending.is_none());
        assert_eq!(s.managed.len(), 1);
        assert!(s.last.unwrap().hire);
        assert!(s.note.contains("needs checking"));
        assert!(rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "hire")));
        assert!(rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "ticket")));
    }
    #[test]
    fn reviewer_hire_is_refused_when_ai_has_been_disabled_since_selection() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let c = Change {
            project: p.id,
            host: "box".into(),
            name: "reviewer1".into(),
            backend: "codex".into(),
            hire: true,
            work: false,
            reviewer: true,
            researcher: false,
            owner_since: None,
            at: 1000,
        };
        rig.bridge.set_ai_enabled(false).unwrap();
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        assert!(
            matches!(live.apply(&c), Err(ApplyError::Refused(reason)) if reason == "Reviewer staffing is paused while AI is disabled")
        );
        assert!(!rig.calls().iter().any(|args| args[0] == "hire"));
    }

    #[test]
    fn live_work_rechecks_the_idle_owner_before_ticketing_the_fake_cli() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "Atlas",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since = crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["Atlas"].since;
        let c = Change {
            project: p.id,
            host: "box".into(),
            name: "Atlas".into(),
            backend: "claude".into(),
            hire: false,
            work: true,
            reviewer: false,
            researcher: false,
            owner_since: Some(since),
            at: 1000,
        };
        Live {
            b: &rig.bridge,
            paused: &|| false,
        }
        .apply(&c)
        .unwrap();
        assert!(rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "ticket")));
        assert!(!rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "hire" || arg == "clock-out")));
    }
    #[test]
    fn missing_remote_metrics_skip_a_host_and_autonomy_or_stop_pauses_live_staffing() {
        let rig = crate::bridge::tests::Rig::new();
        rig.project("down", "chef", "/work/chef");
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        assert!(live.snapshot(&State::default()).unwrap().is_empty());
        assert!(!live.paused());
        let policy = crate::risk::Definitions {
            ask_before_acting_at: Some(crate::risk::Level::Medium),
            ..Default::default()
        };
        crate::risk::save(rig.bridge.store().dir(), &policy).unwrap();
        assert!(live.paused());
        assert!(Live {
            b: &rig.bridge,
            paused: &|| true
        }
        .paused());
    }
    #[test]
    fn off_and_keep_remain_responsive_during_a_runtime_command() {
        struct Waiting {
            began: std::sync::mpsc::Sender<()>,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl World for Waiting {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                Ok(vec![host()])
            }
            fn apply(&self, _: &Change) -> std::result::Result<Applied, ApplyError> {
                self.began.send(()).unwrap();
                self.release.recv().unwrap();
                Ok(Applied {
                    owner_since: Some(42),
                    follow_up: false,
                })
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = std::sync::Arc::new(Runner::new(d.path()));
        r.set(true).unwrap();
        let (began, seen) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let runner = std::sync::Arc::clone(&r);
        let tick = std::thread::spawn(move || {
            runner.tick(
                &Waiting {
                    began,
                    release: wait,
                },
                100,
            )
        });
        seen.recv_timeout(Duration::from_secs(5)).unwrap();
        let (done, observed) = std::sync::mpsc::channel();
        let runner = std::sync::Arc::clone(&r);
        let setter = std::thread::spawn(move || {
            let state = runner.set(false).unwrap();
            runner.keep(BTreeSet::from(["p:Atlas".into()])).unwrap();
            done.send(!state.enabled && state.pending.is_some())
                .unwrap();
        });
        let immediate = observed.recv_timeout(Duration::from_secs(2)).ok();
        release.send(()).unwrap();
        setter.join().unwrap();
        let result = tick.join();
        assert_eq!(
            immediate,
            Some(true),
            "Off or Keep waited for the runtime command"
        );
        result.unwrap().unwrap();
        let s = r.state().unwrap();
        assert!(!s.enabled);
        assert!(s.kept.contains("p:Atlas"));
        assert!(s.pending.is_none());
        assert_eq!(s.managed.len(), 1);
    }
    #[test]
    fn known_refusals_keep_the_host_cooldown_and_audit_the_reason() {
        struct Refusing(std::cell::Cell<usize>);
        impl World for Refusing {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                Ok(vec![host()])
            }
            fn apply(&self, _: &Change) -> std::result::Result<Applied, ApplyError> {
                self.0.set(self.0.get() + 1);
                Err(ApplyError::Refused("runtime signed out".into()))
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(true).unwrap();
        let w = Refusing(std::cell::Cell::new(0));
        r.tick(&w, 100).unwrap();
        r.tick(&w, 160).unwrap();
        assert_eq!(w.0.get(), 1);
        assert!(r.state().unwrap().pending.is_none());
        assert!(
            std::fs::read_to_string(d.path().join("autoscaler-actions.jsonl"))
                .unwrap()
                .contains("runtime signed out")
        );
        r.tick(&w, 400).unwrap();
        assert_eq!(w.0.get(), 2);
    }
    #[test]
    fn a_new_hire_survives_status_lag_and_a_temporarily_unknown_backend() {
        let mut s = State::default();
        let mut h = host();
        track(&mut s, &mut h.pools[0]);
        h.pools[0].agents.clear();
        pick(&mut s, &[h.clone_for_test()], 60);
        assert_eq!(s.managed.len(), 1);
        let mut a = agent("Atlas", "claude");
        a.backend = None;
        h.pools[0].agents.push(a);
        pick(&mut s, &[h.clone_for_test()], 400);
        assert_eq!(s.managed.len(), 1);
        h.pools[0].agents[0].backend = Some("claude".into());
        assert!(managed(&s, &h.pools[0], &h.pools[0].agents[0]));
    }
    #[test]
    fn tracker_readiness_uses_unassigned_non_retro_unlimited_results() {
        let rig = crate::bridge::tests::Rig::new();
        let path = rig.dir.path().join("kitchen");
        let script = std::fs::read_to_string(&path).unwrap();
        let needle = "case \"$1\" in\n  instructions)";
        assert_eq!(script.matches(needle).count(), 1);
        let replacement="case \"$1\" in\n  ready) echo '[{\"id\":\"ready-one\",\"status\":\"open\",\"issue_type\":\"task\"}]' ;;\n  instructions)";
        std::fs::write(&path, script.replacen(needle, replacement, 1)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let beads = crate::beads::ready_work(&rig.bridge, &p).unwrap();
        assert_eq!(beads[0].id, "ready-one");
        assert!(rig.calls().iter().any(|args| args
            == &[
                "ready",
                "--json",
                "--unassigned",
                "--exclude-label",
                "retro",
                "--limit",
                "0"
            ]));
    }
    #[test]
    fn a_projects_ready_work_and_rank_follow_the_hosts_activity_there() {
        let rig = crate::bridge::tests::Rig::new();
        let path = rig.dir.path().join("kitchen");
        let script = std::fs::read_to_string(&path).unwrap();
        let needle = "case \"$1\" in\n  instructions)";
        assert_eq!(script.matches(needle).count(), 1);
        let task = r#"[{"id":"r-1","status":"open","issue_type":"task"}]"#;
        let answer = format!("case \"$1\" in\n  ready|list) echo '{task}' ;;\n  instructions)");
        std::fs::write(&path, script.replacen(needle, &answer, 1)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        let pool = || {
            let hosts = live.hosts(None, true).unwrap();
            let pool = &hosts[0].pools[0];
            (pool.ready, pool.activity)
        };
        let now = crate::chat::now_ms();
        let acted =
            |at| crate::audit::host_changed_task(rig.bridge.store().dir(), &p.id, "r-1", at);
        assert_eq!(pool(), (1, 0.0), "no log yet is not quiet");
        acted(now - 8 * 24 * 60 * 60 * 1000);
        let (ready, old) = pool();
        assert_eq!(ready, 0, "nothing from the host in a week");
        acted(now);
        let (ready, new) = pool();
        assert_eq!(ready, 1);
        assert!(new > old + 0.9, "{old} then {new}");
    }
    #[test]
    fn a_failed_confirmation_audit_cannot_erase_a_confirmed_hire() {
        struct BrokenAudit(PathBuf);
        impl World for BrokenAudit {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                Ok(vec![host()])
            }
            fn apply(&self, _: &Change) -> std::result::Result<Applied, ApplyError> {
                let path = self.0.join("autoscaler-actions.jsonl");
                std::fs::remove_file(&path).unwrap();
                std::fs::create_dir(&path).unwrap();
                Ok(Applied {
                    owner_since: Some(42),
                    follow_up: false,
                })
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(true).unwrap();
        r.tick(&BrokenAudit(d.path().into()), 100).unwrap();
        let s = r.state().unwrap();
        assert!(s.pending.is_none());
        assert_eq!(s.managed.len(), 1);
        assert!(s.last.unwrap().hire);
        assert!(s.note.contains("audit"));
    }
    #[test]
    fn undo_explains_that_keep_must_be_released_and_preserves_its_record() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let mut s = r.set(true).unwrap();
        let c = pick(&mut State::default(), &[host()], 100).unwrap();
        s.last = Some(c);
        r.save(&s).unwrap();
        r.keep(BTreeSet::from(["p:Atlas".into()])).unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        let error = r.undo(&w, 200).err().unwrap();
        assert!(error.contains("kept"));
        let s = r.state().unwrap();
        assert!(!s.enabled);
        assert!(s.last.is_some());
        assert!(w.calls.borrow().is_empty());
    }
    #[test]
    fn undo_says_when_a_message_waits_for_the_agent_it_would_retire() {
        struct Held;
        impl World for Held {
            fn paused(&self) -> bool {
                false
            }
            fn snapshot(&self, _: &State) -> Result<Vec<Host>> {
                let mut h = host();
                h.pools[0].holding.insert("Atlas".into());
                Ok(vec![h])
            }
            fn apply(&self, _: &Change) -> std::result::Result<Applied, ApplyError> {
                panic!("nothing is retired")
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let mut s = r.set(true).unwrap();
        let c = pick(&mut State::default(), &[host()], 100).unwrap();
        assert!(c.hire && c.name == "Atlas");
        s.last = Some(c);
        r.save(&s).unwrap();
        assert_eq!(
            r.undo(&Held, 200).err().unwrap(),
            "A person's message may still wait for that agent. Undo its addition once that is answered or cancelled."
        );
        assert!(r.state().unwrap().last.is_some());
    }
    #[test]
    fn moving_a_project_never_adopts_a_same_named_agent_on_another_mac() {
        let mut state = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        track(&mut state, &mut h.pools[0]);
        state.idle_since.insert(key("p", "Atlas"), 0);
        h.name = "another-mac".into();
        h.pools[0].project.kitchen.host = h.name.clone();
        assert!(pick(&mut state, &[h], 1000).is_none());
        assert!(state.managed.is_empty());
    }
    #[test]
    fn an_unwritable_attempt_log_starts_nothing_and_does_not_create_an_unknown_outcome() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(true).unwrap();
        let path = d.path().join("autoscaler-actions.jsonl");
        std::fs::create_dir(&path).unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        assert!(r.tick(&w, 100).is_err());
        assert!(w.calls.borrow().is_empty());
        assert!(r.state().unwrap().pending.is_none());
        std::fs::remove_dir(&path).unwrap();
        r.tick(&w, 400).unwrap();
        assert_eq!(w.calls.borrow().len(), 1);
    }
    fn agent(name: &str, backend: &str) -> AgentState {
        AgentState {
            name: name.into(),
            role: "eng".into(),
            state: "idle".into(),
            queued: Some(0),
            backend: Some(backend.into()),
            ..Default::default()
        }
    }
    fn pool(id: &str, ready: usize) -> Pool {
        Pool {
            project: Project {
                id: id.into(),
                name: id.into(),
                folder: "/work".into(),
                kitchen: store::KitchenRef {
                    host: "local".into(),
                    name: id.into(),
                },
                chief: "AP".into(),
                subtitle: String::new(),
                remote_agent: None,
                improving: false,
            },
            ready,
            activity: 0.0,
            work_known: true,
            reviews_known: false,
            reviewer_staffing_enabled: true,
            agents: vec![],
            owned: BTreeMap::new(),
            reserved: BTreeSet::new(),
            available: BTreeSet::from(["codex".into(), "claude".into()]),
            holding: BTreeSet::new(),
            personal: BTreeSet::new(),
        }
    }
    fn host() -> Host {
        Host {
            name: "local".into(),
            capacity: 18,
            idle: 60.0,
            count: 2,
            reviewers: 0,
            idle_reviewers: 0,
            codex: 1,
            claude: 1,
            pools: vec![pool("p", 3)],
        }
    }
    fn reviewer(name: &str, backend: &str) -> AgentState {
        AgentState {
            role: "reviewer".into(),
            ..agent(name, backend)
        }
    }
    #[test]
    fn a_stalled_reviewer_does_not_block_growth_but_counts_toward_the_limit() {
        let mut paused = reviewer("reviewer1", "codex");
        paused.state = "paused".into();
        paused.queued = Some(10);
        let mut busy = reviewer("reviewer2", "claude");
        busy.state = "busy".into();
        busy.queued = Some(5);
        let mut agents = vec![paused, busy, reviewer("reviewer3", "codex")];
        agents[2].state = "busy".into();
        let load = ReviewLoad::read(&agents);
        assert_eq!(load.waiting, 5);
        assert!(load.needs_reviewer());

        for n in 4..=MAX_REVIEWERS {
            let mut stalled = reviewer(&format!("reviewer{n}"), "claude");
            stalled.state = "blocked".into();
            agents.push(stalled);
        }
        assert!(!ReviewLoad::read(&agents).needs_reviewer());
    }

    #[test]
    fn warm_reviewers_grow_for_reply_and_code_work_and_release_only_idle_extras() {
        let mut state = State::default();
        let mut h = host();
        let p = &mut h.pools[0];
        p.ready = 0;
        p.reviews_known = true;
        let first = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(first.hire && first.reviewer && !first.work);
        assert_eq!(
            (first.name.as_str(), first.backend.as_str()),
            ("reviewer1", "codex")
        );
        h.pools[0].reserved.insert(first.name);
        h.pools[0].agents.push(reviewer("reviewer1", "codex"));
        let second = pick(&mut state, &[h.clone_for_test()], COOLDOWN).unwrap();
        assert!(second.hire && second.reviewer);
        assert_eq!(
            (second.name.as_str(), second.backend.as_str()),
            ("reviewer2", "claude")
        );
        h.pools[0].reserved.insert(second.name);
        h.pools[0].agents.push(reviewer("reviewer2", "claude"));
        assert!(pick(&mut state, &[h.clone_for_test()], 2 * COOLDOWN).is_none());

        let p = &mut h.pools[0];
        p.agents[0].state = "busy".into();
        p.agents[0].active = Some("code-review".into());
        assert!(
            pick(&mut state, &[h.clone_for_test()], 2 * COOLDOWN)
                .unwrap()
                .reviewer
        );

        // Keep two idle reviewers with one long code review running and another queued.
        let p = &mut h.pools[0];
        p.agents[0] = reviewer("reviewer1", "codex");
        let mut manual = reviewer("manual-reviewer", "claude");
        manual.state = "busy".into();
        manual.active = Some("code-review".into());
        manual.queued = Some(3);
        p.agents.push(manual);
        assert!(pick(&mut state, &[h.clone_for_test()], 2 * COOLDOWN).is_none());
        h.pools[0].agents.last_mut().unwrap().queued = Some(4);
        let budget = h.capacity;
        h.capacity = h.count;
        assert!(pick(&mut state, &[h.clone_for_test()], 2 * COOLDOWN).is_none());
        h.capacity = budget;
        let extra = pick(&mut state, &[h.clone_for_test()], 2 * COOLDOWN).unwrap();
        assert!(extra.hire && extra.reviewer);
        assert_eq!(extra.name, "reviewer3");

        let p = &mut h.pools[0];
        p.agents.pop();
        p.agents.push(reviewer(&extra.name, &extra.backend));
        p.owned.insert(extra.name.clone(), 42);
        p.reviews_known = true;
        state.managed.push(Managed {
            change: extra.clone(),
            owner_since: 42,
        });
        assert!(pick(&mut state, &[h.clone_for_test()], 3 * COOLDOWN).is_none());
        let rested = 3 * COOLDOWN + IDLE;
        state.kept.insert(format!("p:{}", extra.name));
        assert!(pick(&mut state, &[h.clone_for_test()], rested).is_none());
        state.kept.clear();
        // A lone Claude reviewer can serve explicitly routed code reviews.
        let mut claude = extra.clone();
        claude.name = "reviewer2".into();
        claude.backend = "claude".into();
        h.pools[0].owned.insert(claude.name.clone(), 42);
        state.managed.insert(
            0,
            Managed {
                change: claude.clone(),
                owner_since: 42,
            },
        );
        state
            .idle_since
            .insert(key("p", &claude.name), 3 * COOLDOWN);
        let retire = pick(&mut state, &[h.clone_for_test()], rested).unwrap();
        assert!(!retire.hire && retire.reviewer && !retire.work);
        assert_eq!(retire.name, extra.name);
        h.pools[0].agents.remove(0);
        assert!(pick(&mut state, &[h], rested).is_none());
    }

    #[test]
    fn warm_reviewer_starts_in_the_reviewer_role_without_build_work() {
        use std::os::unix::fs::PermissionsExt;
        let rig = crate::bridge::tests::Rig::new();
        let codex = rig.dir.path().join("codex");
        std::fs::write(&codex, "#!/bin/sh\nprintf 'Logged in\\n'\n").unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let c = Change {
            project: p.id,
            host: "box".into(),
            name: "reviewer1".into(),
            backend: "codex".into(),
            hire: true,
            work: false,
            reviewer: true,
            researcher: false,
            owner_since: None,
            at: 1000,
        };
        let r = Runner::new(rig.bridge.store().dir());
        r.apply(
            &Live {
                b: &rig.bridge,
                paused: &|| false,
            },
            &mut State::default(),
            c,
        )
        .unwrap();
        let calls = rig.calls();
        assert!(calls.iter().any(|args| args.iter().any(|arg| arg == "hire")
            && args.windows(2).any(|args| args == ["--role", "reviewer"])));
        assert!(!calls
            .iter()
            .any(|args| args.iter().any(|arg| arg == "ticket")));
        assert!(r.state().unwrap().managed[0].change.reviewer);
    }

    fn researcher(name: &str, backend: &str) -> AgentState {
        AgentState {
            role: "researcher".into(),
            ..agent(name, backend)
        }
    }
    fn lead() -> AgentState {
        AgentState {
            role: "sous".into(),
            ..agent("sous", "claude")
        }
    }
    /// Records a hire `pick` chose the way a confirmed apply does, and puts the agent on the roster.
    fn hired(state: &mut State, h: &mut Host, c: &Change, since: u64, agent: AgentState) {
        let p = &mut h.pools[0];
        p.reserved.insert(c.name.clone());
        p.owned.insert(c.name.clone(), since);
        p.agents.push(agent);
        h.count += 1;
        state.managed.push(Managed {
            change: c.clone(),
            owner_since: since,
        });
    }

    #[test]
    fn a_running_lead_keeps_one_idle_researcher_warm_with_staffing_off() {
        let mut state = State::default();
        let mut h = host();
        let researchers =
            |state: &mut State, h: &Host, now| pick_in(state, &[h.clone_for_test()], now, false);
        // No lead running: no researcher, and staffing off adds no build agent for the ready work.
        assert!(researchers(&mut state, &h, 0).is_none());

        // 0 -> 1 idle.
        h.pools[0].agents.push(lead());
        let first = researchers(&mut state, &h, 0).unwrap();
        assert!(first.hire && first.researcher && !first.reviewer && !first.work);
        assert_eq!(
            (first.name.as_str(), first.backend.as_str()),
            ("researcher-1", "codex")
        );
        hired(
            &mut state,
            &mut h,
            &first,
            41,
            researcher("researcher-1", "codex"),
        );
        assert!(researchers(&mut state, &h, COOLDOWN).is_none());

        // 1 busy -> 2 hired, and no third while the second is starting.
        h.pools[0].agents[1].state = "busy".into();
        h.pools[0].agents[1].active = Some("question".into());
        let second = researchers(&mut state, &h, COOLDOWN).unwrap();
        assert!(second.hire && second.researcher);
        assert_eq!(second.name, "researcher-2");
        let mut starting = researcher("researcher-2", "codex");
        starting.state = "starting".into();
        // A runtime that doesn't report the queue of an agent still starting.
        starting.queued = None;
        hired(&mut state, &mut h, &second, 42, starting);
        assert!(researchers(&mut state, &h, 2 * COOLDOWN).is_none());

        // Both idle -> back to 1 once the quiet period passes: the newest goes.
        h.pools[0].agents[1] = researcher("researcher-1", "codex");
        h.pools[0].agents[2] = researcher("researcher-2", "codex");
        assert!(researchers(&mut state, &h, 2 * COOLDOWN).is_none());
        assert!(researchers(&mut state, &h, 2 * COOLDOWN + IDLE - 1).is_none());
        // A kept researcher stays, and the other idle one goes instead.
        state.kept.insert("p:researcher-2".into());
        let other = researchers(&mut state, &h, 2 * COOLDOWN + IDLE).unwrap();
        assert_eq!((other.name.as_str(), other.hire), ("researcher-1", false));
        state.kept.clear();
        let retire = researchers(&mut state, &h, 2 * COOLDOWN + IDLE).unwrap();
        assert!(!retire.hire && !retire.work && retire.researcher && !retire.reviewer);
        assert_eq!(retire.name, "researcher-2");
        h.pools[0].agents.pop();
        h.pools[0].reserved.remove("researcher-2");
        h.count -= 1;
        assert!(researchers(&mut state, &h, 3 * COOLDOWN + IDLE).is_none());

        // A full Mac hires none, nor one whose CPU is too busy.
        h.pools[0].agents[1].state = "busy".into();
        let room = (h.count, h.idle);
        h.count = h.capacity;
        assert!(researchers(&mut state, &h, 4 * COOLDOWN).is_none());
        (h.count, h.idle) = (room.0, HIRE_IDLE_CPU);
        assert!(researchers(&mut state, &h, 4 * COOLDOWN).is_none());
        h.idle = room.1;
        assert_eq!(
            researchers(&mut state, &h, 4 * COOLDOWN).unwrap().name,
            "researcher-2"
        );
    }

    #[test]
    fn staffing_off_still_ticks_in_a_researcher_and_stop_holds_it() {
        struct Leading(Fake);
        impl World for Leading {
            fn paused(&self) -> bool {
                self.0.paused()
            }
            fn snapshot(&self, s: &State) -> Result<Vec<Host>> {
                assert!(!s.enabled);
                let mut h = host();
                h.pools[0].agents.push(lead());
                Ok(vec![h])
            }
            fn apply(&self, c: &Change) -> std::result::Result<Applied, ApplyError> {
                self.0.apply(c)
            }
        }
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        r.set(false).unwrap();
        let w = Leading(Fake {
            paused: std::cell::Cell::new(true),
            fail: false,
            calls: Default::default(),
        });
        r.tick(&w, 100).unwrap();
        assert!(w.0.calls.borrow().is_empty());
        w.0.paused.set(false);
        r.tick(&w, 100).unwrap();
        let calls = w.0.calls.borrow();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].hire && calls[0].researcher);
        assert_eq!(calls[0].name, "researcher-1");
        let s = r.state().unwrap();
        assert!(!s.enabled);
        assert_eq!(s.note, "Added researcher-1 (codex)");
    }

    #[test]
    fn a_researcher_paused_on_a_usage_limit_holds_off_the_next_hire() {
        let mut state = State::default();
        let mut h = host();
        let mut paused = researcher("researcher-1", "codex");
        paused.state = "paused".into();
        paused.paused = Some("rate_limit: weekly".into());
        paused.queued = Some(1);
        h.pools[0].agents = vec![lead(), paused];
        h.pools[0].reserved.insert("researcher-1".into());
        let researchers =
            |state: &mut State, h: &Host, now| pick_in(state, &[h.clone_for_test()], now, false);
        // Cooldown after cooldown, the paused researcher brings in no second one.
        for n in 0..4 {
            assert!(researchers(&mut state, &h, n * COOLDOWN).is_none());
        }
        assert!(!needs_researcher(&h.pools[0].agents));
        // Plain kitchen status gives no reason for a pause that isn't a usage limit.
        h.pools[0].agents[1].paused = None;
        assert!(!needs_researcher(&h.pools[0].agents));
        // Nor beside a busy one.
        let mut busy = researcher("researcher-2", "codex");
        busy.state = "busy".into();
        busy.active = Some("question".into());
        h.pools[0].agents.push(busy);
        h.pools[0].reserved.insert("researcher-2".into());
        assert!(researchers(&mut state, &h, 4 * COOLDOWN).is_none());
        // Nor does one held at a permission prompt, the reason kitchen reports.
        h.pools[0].agents[1].state = "busy".into();
        h.pools[0].agents[1].paused = None;
        h.pools[0].agents[1].blocked = Some(serde_json::json!({"reason": "permission prompt"}));
        assert!(researchers(&mut state, &h, 5 * COOLDOWN).is_none());
        // Once every live researcher is busy, the next is hired.
        h.pools[0].agents[1].blocked = None;
        let next = researchers(&mut state, &h, 6 * COOLDOWN).unwrap();
        assert!(next.hire && next.researcher);
        assert_eq!(next.name, "researcher-3");
        assert!(needs_researcher(&h.pools[0].agents));
        // One still starting holds off the next, even with a ticket already queued to it.
        let mut starting = researcher("researcher-3", "codex");
        starting.state = "starting".into();
        starting.queued = Some(1);
        h.pools[0].agents.push(starting);
        h.pools[0].reserved.insert("researcher-3".into());
        assert!(researchers(&mut state, &h, 7 * COOLDOWN).is_none());
        assert!(!needs_researcher(&h.pools[0].agents));
    }

    #[test]
    fn researchers_never_take_build_work_or_retire_as_build_agents() {
        let mut state = State {
            enabled: true,
            ..State::default()
        };
        let mut h = host();
        h.pools[0].agents.push(lead());
        // Three ready tasks with staffing on: the room goes to a build agent before a researcher.
        let build = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(build.hire && !build.work && !build.researcher && !build.reviewer);
        assert_eq!(build.name, "Atlas");
        h.pools[0].ready = 0;
        let first = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(first.hire && first.researcher);
        hired(
            &mut state,
            &mut h,
            &first,
            41,
            researcher("researcher-1", "codex"),
        );
        // Ready work and an idle researcher Yoke added: the researcher gets no ticket for it.
        h.pools[0].ready = 3;
        let build = pick(&mut state, &[h.clone_for_test()], COOLDOWN).unwrap();
        assert!(build.hire && !build.work && !build.researcher);
        assert_eq!(build.name, "Atlas");
        // No ready work and a long idle spell: the lone researcher stays.
        h.pools[0].ready = 0;
        assert!(pick(&mut state, &[h.clone_for_test()], COOLDOWN).is_none());
        assert!(pick(&mut state, &[h.clone_for_test()], COOLDOWN + IDLE).is_none());
    }

    #[test]
    fn a_warm_researcher_starts_in_the_researcher_role_without_a_task_ticket() {
        use std::os::unix::fs::PermissionsExt;
        let rig = crate::bridge::tests::Rig::new();
        let codex = rig.dir.path().join("codex");
        std::fs::write(&codex, "#!/bin/sh\nprintf 'Logged in\\n'\n").unwrap();
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let mut h = host();
        h.name = "box".into();
        h.pools[0].project = p.clone();
        let c = Change {
            researcher: true,
            ..hire_change(&h.pools[0], &h, "researcher-1".into(), false, 1000)
        };
        let r = Runner::new(rig.bridge.store().dir());
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        // Staffing is off: the researcher pool runs anyway.
        r.set(false).unwrap();
        assert!(r.apply(&live, &mut State::default(), c.clone()).unwrap());
        let calls = rig.calls();
        assert!(calls.iter().any(|args| args.iter().any(|arg| arg == "hire")
            && args.windows(2).any(|args| args == ["--role", "researcher"])));
        assert!(!calls
            .iter()
            .any(|args| args.iter().any(|arg| arg == "ticket")));
        let saved = r.state().unwrap();
        assert!(saved.managed[0].change.researcher && !saved.enabled);
        let role = rig.dir.path().join(".kitchen/roles/researcher.md");
        let text = std::fs::read_to_string(&role).unwrap();
        assert!(text.starts_with(
            "+++\ndescription = \"Answers the research questions a project's lead hands it.\"\n+++\nYou are a researcher in this project."
        ), "{text}");
        assert!(
            text.contains("Never claim tasks from the tracker, take code reviews"),
            "{text}"
        );
        // A researcher role someone wrote on that Mac stays as they wrote it.
        std::fs::write(&role, "Mine.\n").unwrap();
        let again = Change {
            name: "researcher-2".into(),
            at: 2000,
            ..c
        };
        assert!(r.apply(&live, &mut State::default(), again).unwrap());
        assert_eq!(std::fs::read_to_string(&role).unwrap(), "Mine.\n");
    }

    #[test]
    fn disabling_ai_reclaims_a_managed_idle_reviewer_for_waiting_build_work() {
        let mut state = State::default();
        let mut h = host();
        h.capacity = h.count;
        let warm = hire_change(&h.pools[0], &h, "reviewer1".into(), true, 0);
        let p = &mut h.pools[0];
        p.reviews_known = false;
        p.agents.push(reviewer(&warm.name, &warm.backend));
        p.owned.insert(warm.name.clone(), 42);
        state.managed.push(Managed {
            change: warm.clone(),
            owner_since: 42,
        });
        assert!(pick(&mut state, &[h.clone_for_test()], 0).is_none());
        assert!(pick(&mut state, &[h.clone_for_test()], IDLE).is_none());
        h.pools[0].reviewer_staffing_enabled = false;
        let retire = pick(&mut state, &[h], IDLE).unwrap();
        assert!(!retire.hire && retire.reviewer);
        assert_eq!(retire.name, warm.name);
    }

    #[test]
    fn reviewer_retirement_rechecks_the_floor_and_yields_to_dispatch() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"reviewer1","role":"reviewer","state":"idle","queued":0,"backend":"claude"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        crate::owners::hired(
            rig.bridge.store(),
            &p.id,
            "reviewer1",
            crate::owners::current(&rig.bridge),
        )
        .unwrap();
        let since =
            crate::owners::load(rig.bridge.store()).unwrap().projects[&p.id]["reviewer1"].since;
        Runner::new(rig.bridge.store().dir()).set(true).unwrap();
        let c = Change {
            project: p.id.clone(),
            host: "box".into(),
            name: "reviewer1".into(),
            backend: "claude".into(),
            hire: false,
            work: false,
            reviewer: true,
            researcher: false,
            owner_since: Some(since),
            at: IDLE,
        };
        let live = Live {
            b: &rig.bridge,
            paused: &|| false,
        };
        assert!(
            matches!(live.apply(&c), Err(ApplyError::Refused(reason)) if reason == "The reviewer is needed in the pool")
        );
        rig.bridge.set_ai_enabled(false).unwrap();
        assert!(matches!(
            reply_review::try_dispatch(&rig.bridge, &p, || live.apply(&c)),
            Some(Err(ApplyError::Refused(reason))) if reason == "Reviewer dispatch is busy. Try again shortly."
        ));
        assert!(!rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "clock-out")));
        live.apply(&c).unwrap();
        assert!(rig
            .calls()
            .iter()
            .any(|args| args.iter().any(|arg| arg == "clock-out")));
    }

    #[test]
    fn a_managed_reviewer_does_not_take_build_work_in_its_project() {
        let mut state = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;

        let warm = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(warm.hire && warm.reviewer);
        h.pools[0].agents.push(reviewer(&warm.name, &warm.backend));
        h.pools[0].owned.insert(warm.name.clone(), 42);
        state.managed.push(Managed {
            change: warm.clone(),
            owner_since: 42,
        });
        h.count = h.capacity - 1;
        h.pools[0].ready = 1;

        let build = pick(&mut state, &[h], COOLDOWN).unwrap();
        assert!(build.hire && !build.reviewer);
        assert_ne!(build.name, warm.name);
    }

    #[test]
    fn reviewers_leave_a_host_slot_for_later_build_work_in_another_project() {
        let mut state = State::default();
        let mut h = host();
        h.capacity = h.count + 2;
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;

        let warm = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(warm.hire && warm.reviewer);
        h.pools[0].agents.push(reviewer(&warm.name, &warm.backend));
        h.pools[0].owned.insert(warm.name.clone(), 42);
        state.managed.push(Managed {
            change: warm.clone(),
            owner_since: 42,
        });
        h.count += 1;
        assert!(pick(&mut state, &[h.clone_for_test()], 0).is_none());

        h.pools.push(pool("other", 1));
        let build = pick(&mut state, &[h.clone_for_test()], IDLE).unwrap();
        assert!(build.hire && !build.reviewer);
        assert_eq!(build.project, "other");

        h.count = h.capacity;
        assert!(pick(&mut state, &[h], 2 * IDLE).is_none());
    }

    #[test]
    fn reviewer_hires_share_the_host_cooldown_across_projects() {
        let mut state = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;
        let first = pick(&mut state, &[h.clone_for_test()], 10).unwrap();
        assert!(first.hire && first.reviewer);
        state.changed.insert(first.host.clone(), first.at);

        let mut second = pool("second", 0);
        second.reviews_known = true;
        h.pools.push(second);
        assert!(pick(&mut state, &[h.clone_for_test()], first.at + COOLDOWN - 1).is_none());
        assert!(
            pick(&mut state, &[h], first.at + COOLDOWN)
                .unwrap()
                .reviewer
        );
    }

    #[test]
    fn a_full_host_can_reclaim_an_idle_reviewer_for_builds_while_two_stay_ready() {
        let mut state = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;
        let warm = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        h.pools[0].agents.push(reviewer(&warm.name, &warm.backend));
        h.pools[0].owned.insert(warm.name.clone(), 42);
        state.managed.push(Managed {
            change: warm.clone(),
            owner_since: 42,
        });

        h.pools[0].agents.push(reviewer("otherreviewer", "claude"));
        h.pools.push(pool("builds", 1));
        h.count = h.capacity;
        h.idle_reviewers = REVIEWER_FLOOR;
        assert!(pick(&mut state, &[h.clone_for_test()], 0).is_none());
        assert!(pick(&mut state, &[h.clone_for_test()], IDLE).is_none());
        h.idle_reviewers += 1;
        let mut waiting = reviewer("waiting", "codex");
        waiting.state = "busy".into();
        waiting.queued = Some(1);
        h.pools[0].agents.push(waiting);
        assert!(pick(&mut state, &[h.clone_for_test()], IDLE).is_none());

        h.pools[0].agents.pop();
        let busy_cpu = h.idle;
        h.idle = 15.0;
        assert!(
            pick(&mut state, &[h.clone_for_test()], IDLE).is_none(),
            "a build that can't be hired on a busy CPU frees no reviewer"
        );
        h.idle = busy_cpu;
        let retire = pick(&mut state, &[h], IDLE).unwrap();
        assert!(retire.reviewer && !retire.hire);
        assert_eq!(retire.name, warm.name);
    }

    #[test]
    fn a_project_below_the_warm_floor_gets_capacity_before_a_busy_pool_grows() {
        let mut state = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;
        let mut busy = reviewer("reviewer3", "codex");
        busy.state = "busy".into();
        busy.queued = Some(8);
        h.pools[0].agents = vec![
            reviewer("reviewer1", "codex"),
            reviewer("reviewer2", "claude"),
            busy,
        ];
        let mut project = pool("second", 0);
        project.reviews_known = true;
        h.pools.push(project);
        let review = pick(&mut state, &[h], 60).unwrap();
        assert!(review.hire && review.reviewer);
        assert_eq!(review.project, "second");
    }

    #[test]
    fn a_small_host_keeps_its_warm_pool_below_the_floor() {
        for (capacity, reviewers) in [(1, 0), (3, 1)] {
            let mut state = State::default();
            let mut h = host();
            h.capacity = capacity;
            h.count = reviewers;
            h.reviewers = reviewers;
            h.pools[0].ready = 0;
            h.pools[0].reviews_known = true;
            assert!(
                pick(&mut state, &[h], 0).is_none(),
                "capacity {capacity} leaves half its budget and its last slot to other roles"
            );
        }
    }

    #[test]
    fn review_growth_preserves_half_the_host_for_other_roles_and_waits_for_builds() {
        let mut state = State::default();
        let mut h = host();
        h.capacity = 8;
        h.count = 4;
        h.reviewers = 4;
        h.pools[0].ready = 0;
        h.pools[0].reviews_known = true;
        assert!(pick(&mut state, &[h.clone_for_test()], 0).is_none());

        h.reviewers -= 1;
        h.pools.push(pool("builds", 1));
        let build = pick(&mut state, &[h.clone_for_test()], 0).unwrap();
        assert!(build.hire && !build.reviewer);
        assert_eq!(build.project, "builds");

        h.pools.pop();
        let review = pick(&mut state, &[h], 0).unwrap();
        assert!(review.hire && review.reviewer);
    }

    fn track(s: &mut State, p: &mut Pool) {
        let a = agent("Atlas", "claude");
        p.owned.insert(a.name.clone(), 42);
        s.managed.push(Managed {
            change: Change {
                project: p.project.id.clone(),
                host: "local".into(),
                name: a.name.clone(),
                backend: "claude".into(),
                hire: true,
                work: false,
                reviewer: false,
                researcher: false,
                owner_since: None,
                at: 0,
            },
            owner_since: 42,
        });
        p.agents.push(a);
    }
    #[test]
    fn conservative_capacity_and_invalid_metrics() {
        assert_eq!(budget(18.0, 128.0 * 1_073_741_824.0), Some(18));
        assert_eq!(budget(16.0, 24.0 * 1_073_741_824.0), Some(4));
        assert_eq!(budget(4.0, 4.0 * 1_073_741_824.0), Some(1));
        assert_eq!(budget(f64::NAN, 10.0), None);
        assert_eq!(budget(0.0, 10.0), None);
        assert_eq!(budget(2.0, f64::INFINITY), None);
    }
    #[test]
    fn only_unmet_ready_work_grows_and_backends_balance() {
        let mut h = host();
        let mut s = State::default();
        let c = pick(&mut s, &[h.clone_for_test()], 100).unwrap();
        assert!(c.hire);
        assert_eq!(c.backend, "codex");
        h.codex = 2;
        assert_eq!(
            pick(&mut s, &[h.clone_for_test()], 100).unwrap().backend,
            "claude"
        );
        h.pools[0].ready = 0;
        assert!(pick(&mut s, &[h.clone_for_test()], 100).is_none());
        h.pools[0].ready = 1;
        h.pools[0].agents.push(agent("Finch", "codex"));
        assert!(pick(&mut s, &[h], 100).is_none());
    }
    /// The projects the next `n` build agents go to on `h`, each one busy once hired, with a
    /// place free for only one more each time.
    fn places(s: &mut State, h: &mut Host, n: usize) -> Vec<String> {
        (0..n)
            .map(|i| {
                h.capacity = h.count + 1;
                let c = pick(s, &[h.clone_for_test()], i as i64 * COOLDOWN).unwrap();
                assert!(c.hire && !c.reviewer, "{c:?}");
                h.count += 1;
                c.project
            })
            .collect()
    }
    #[test]
    fn the_last_free_place_goes_where_the_person_is_active_not_to_the_longest_list() {
        let mut h = host();
        h.pools = vec![pool("busy", 2), pool("long", 40)];
        h.pools[0].activity = 1.5;
        h.pools[1].activity = 0.5;
        assert_eq!(places(&mut State::default(), &mut h, 1), ["busy"]);
        h.pools[1].activity = 2.0;
        assert_eq!(places(&mut State::default(), &mut h, 1), ["long"]);
        // Equally active: the longer list, as before.
        h.pools[1].activity = 1.5;
        assert_eq!(places(&mut State::default(), &mut h, 1), ["long"]);
    }
    #[test]
    fn a_less_active_project_is_passed_over_three_times_at_most() {
        let mut h = host();
        h.pools = vec![pool("busy", 100), pool("calm", 100)];
        h.pools[0].activity = 50.0;
        let mut s = State::default();
        let got = places(&mut s, &mut h, 8);
        let expected = ["busy", "busy", "busy", "calm"];
        assert_eq!(got, [expected, expected].concat());
        // Its turn is kept only while it has work waiting.
        assert_eq!(places(&mut s, &mut h, 2), ["busy", "busy"]);
        h.pools[1].ready = 0;
        assert_eq!(places(&mut s, &mut h, 1), ["busy"]);
        h.pools[1].ready = 100;
        assert_eq!(places(&mut s, &mut h, 2), ["busy", "busy"]);
        // A failed read of its work doesn't lose its place in the turns.
        (h.pools[1].ready, h.pools[1].work_known) = (0, false);
        assert_eq!(places(&mut s, &mut h, 1), ["busy"]);
        (h.pools[1].ready, h.pools[1].work_known) = (100, true);
        assert_eq!(places(&mut s, &mut h, 2), ["busy", "calm"]);
    }
    #[test]
    fn with_four_projects_waiting_the_most_active_still_gets_most_places() {
        let mut h = host();
        h.pools = ["a", "b", "c", "d"].map(|id| pool(id, 100)).into();
        for (p, activity) in h.pools.iter_mut().zip([50.0, 3.0, 2.0, 1.0]) {
            p.activity = activity;
        }
        let got = places(&mut State::default(), &mut h, 32).concat();
        assert_eq!(got, "aaaaaaaaabcdaaaaaaabcdaaaaaaabcd");
    }
    #[test]
    fn activity_never_adds_past_the_macs_room_or_stops_a_working_agent() {
        let mut h = host();
        h.pools = vec![pool("busy", 9), pool("calm", 9)];
        h.pools[0].activity = 50.0;
        let mut s = State::default();
        track(&mut s, &mut h.pools[1]);
        h.pools[1].agents[0].state = "busy".into();
        h.count = h.capacity;
        for minute in 0..60 {
            assert_eq!(pick(&mut s, &[h.clone_for_test()], minute * 60), None);
        }
    }
    #[test]
    fn a_quiet_project_starts_no_background_work_unless_it_keeps_improving() {
        assert_eq!(staffable(5, false, false), 5);
        assert_eq!(staffable(5, true, false), 0);
        assert_eq!(staffable(5, true, true), 5);
    }
    impl Host {
        fn clone_for_test(&self) -> Self {
            Self {
                name: self.name.clone(),
                capacity: self.capacity,
                idle: self.idle,
                count: self.count,
                reviewers: self.reviewers,
                idle_reviewers: self.idle_reviewers,
                codex: self.codex,
                claude: self.claude,
                pools: self.pools.clone(),
            }
        }
    }
    #[test]
    fn all_agents_share_host_budget_and_busy_cpu_refuses_growth() {
        let mut h = host();
        h.pools.push(pool("another", 100));
        h.count = 18;
        assert!(pick(&mut State::default(), &[h.clone_for_test()], 100).is_none());
        h.count = 2;
        h.idle = 15.0;
        assert!(pick(&mut State::default(), &[h], 100).is_none());
    }
    #[test]
    fn a_mac_hovering_at_the_room_line_adds_one_agent_and_keeps_it() {
        // One ready task, readings each minute: 12% idle, and 16% once every 20 minutes.
        // The agent added at 16% can't claim at 12%; it must not be retired and re-added.
        let mut s = State::default();
        let mut h = host();
        h.pools[0].ready = 1;
        let (mut adds, mut retires) = (0, 0);
        // Applies what staffing picked, as the live loop does; says whether it added or retired.
        let step = |s: &mut State, h: &mut Host, now: i64| -> Option<bool> {
            let c = pick(s, &[h.clone_for_test()], now)?;
            s.changed.insert(c.host.clone(), c.at);
            let p = &mut h.pools[0];
            if c.hire {
                p.agents.push(agent(&c.name, &c.backend));
                let owner = now as u64 + 1;
                p.owned.insert(c.name.clone(), owner);
                s.managed.push(Managed {
                    change: c,
                    owner_since: owner,
                });
                h.count += 1;
                Some(true)
            } else if !c.work {
                p.agents.retain(|a| a.name != c.name);
                p.owned.remove(&c.name);
                s.managed.retain(|m| m.change.name != c.name);
                h.count -= 1;
                Some(false)
            } else {
                None
            }
        };
        for minute in 0..240 {
            h.idle = if minute % 20 == 0 { 16.0 } else { 12.0 };
            match step(&mut s, &mut h, minute * 60) {
                Some(true) => adds += 1,
                Some(false) => retires += 1,
                None => {}
            }
        }
        assert_eq!((adds, retires), (1, 0));
        // With no idle CPU at all, the idle agent goes.
        for minute in 240..260 {
            h.idle = 0.0;
            match step(&mut s, &mut h, minute * 60) {
                Some(true) => adds += 1,
                Some(false) => retires += 1,
                None => {}
            }
        }
        assert_eq!((adds, retires), (1, 1));
        // Memory pressure reads as no idle CPU, so it retires too.
        assert_eq!(room_idle(crate::preamble::ROOM_MIN_MEMORY - 1.0, 60.0), 0.0);
    }

    #[test]
    fn staffing_grows_by_the_room_rule_agents_claim_by() {
        // CPU at 85.0% busy is no room; just under it is room.
        let mut h = host();
        h.idle = 15.0;
        assert!(pick(&mut State::default(), &[h.clone_for_test()], 100).is_none());
        h.idle = 15.5;
        assert!(pick(&mut State::default(), &[h], 100).unwrap().hire);
        // Free memory 24% is no room; 25% is.
        assert_eq!(room_idle(24.0, 60.0), 0.0);
        assert_eq!(room_idle(25.0, 60.0), 60.0);
    }
    #[test]
    fn unavailable_first_host_does_not_hide_work_on_another_mac() {
        let mut a = host();
        a.pools.clear();
        let mut b = host();
        b.name = "other-mac".into();
        assert_eq!(
            pick(&mut State::default(), &[a, b], 100).unwrap().host,
            "other-mac"
        );
    }
    #[test]
    fn retires_only_own_continuously_idle_agent_after_ten_minutes() {
        let mut s = State::default();
        let mut h = host();
        h.pools[0].ready = 0;
        track(&mut s, &mut h.pools[0]);
        assert!(pick(&mut s, &[h.clone_for_test()], 100).is_none());
        assert!(pick(&mut s, &[h.clone_for_test()], 699).is_none());
        let c = pick(&mut s, &[h.clone_for_test()], 700).unwrap();
        assert!(!c.hire);
        assert_eq!(c.name, "Atlas");
        h.pools[0].owned.insert("Atlas".into(), 43);
        assert!(pick(&mut s, &[h], 800).is_none());
    }
    #[test]
    fn never_retires_busy_queued_unknown_or_manual_agents() {
        for field in [
            "busy", "queued", "unknown", "active", "blocked", "paused", "sous", "reviewer",
        ] {
            let mut s = State::default();
            let mut h = host();
            h.pools[0].ready = 0;
            track(&mut s, &mut h.pools[0]);
            let a = &mut h.pools[0].agents[0];
            match field {
                "busy" => a.state = "busy".into(),
                "queued" => a.queued = Some(1),
                "unknown" => a.queued = None,
                "active" => a.active = Some("ticket".into()),
                "blocked" => a.blocked = Some(serde_json::json!({})),
                "paused" => a.paused = Some("limit".into()),
                "sous" => a.role = "sous".into(),
                _ => a.name = "reviewer39".into(),
            }
            s.idle_since.insert(key("p", "Atlas"), 0);
            assert!(pick(&mut s, &[h], 1000).is_none(), "{field}");
        }
        let mut h = host();
        h.pools[0].ready = 0;
        h.pools[0].agents.push(agent("manual", "claude"));
        assert!(pick(&mut State::default(), &[h], 1000).is_none());
    }
    #[test]
    fn an_agent_a_message_waits_for_is_never_picked_so_its_mac_still_hires() {
        let mut h = host();
        h.pools[0].ready = 0;
        let mut s = State::default();
        track(&mut s, &mut h.pools[0]);
        s.idle_since.insert(key("p", "Atlas"), 0);
        h.pools[0].holding.insert("Atlas".into());
        let mut hiring = h.clone_for_test();
        hiring.pools.push(pool("q", 3));
        let c = pick(&mut s, &[hiring], 1000).unwrap();
        assert!(c.hire && c.project == "q");
        assert!(pick(&mut s, &[h.clone_for_test()], 1000).is_none());
        // The message is over: it gets the whole idle time from then.
        h.pools[0].holding.clear();
        assert!(pick(&mut s, &[h.clone_for_test()], 1100).is_none());
        let c = pick(&mut s, &[h], 1100 + IDLE).unwrap();
        assert!(!c.hire && c.name == "Atlas");
    }
    #[test]
    fn a_busy_interval_resets_idle_timer_and_each_host_has_cooldown() {
        let mut h = host();
        h.pools[0].ready = 0;
        let mut s = State::default();
        track(&mut s, &mut h.pools[0]);
        pick(&mut s, &[h.clone_for_test()], 0);
        h.pools[0].agents[0].state = "busy".into();
        pick(&mut s, &[h.clone_for_test()], 500);
        h.pools[0].agents[0].state = "idle".into();
        assert!(pick(&mut s, &[h.clone_for_test()], 600).is_none());
        s.changed.insert("local".into(), 1100);
        assert!(pick(&mut s, &[h], 1200).is_none());
    }
    #[test]
    fn names_respect_saved_aliases_and_handles() {
        let mut h = host();
        h.pools[0].reserved.extend(["atlas".into(), "cedar".into()]);
        assert_eq!(pick(&mut State::default(), &[h], 0).unwrap().name, "Finch");
    }
    #[test]
    fn session_list_reserves_names_and_staffing_survives_corruption() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "chef", "/");
        let other = rig.project("box", "other", "/");
        crate::session_members::connect(&rig.bridge, &p, "Atlas", "Ana").unwrap();
        let projects = [p.clone(), other.clone()];
        let picked = |p: &Project| {
            let mut h = host();
            h.pools[0].reserved =
                reserved_names(rig.bridge.store(), p, &projects, &[], &Default::default());
            pick(&mut State::default(), &[h], 0).unwrap().name
        };
        assert_eq!(picked(&p), "Cedar");
        assert_eq!(picked(&other), "Atlas");

        let file = rig.bridge.store().dir().join("session-members.json");
        std::fs::write(&file, "{").unwrap();
        assert_eq!(picked(&p), "Atlas");
        assert_eq!(picked(&other), "Atlas");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
    }
    #[test]
    fn ready_queue_excludes_people_retros_very_high_epics_assigned_and_blocked_tasks() {
        fn bead(id: &str) -> crate::beads::Bead {
            serde_json::from_value(serde_json::json!({"id":id,"status":"open","issue_type":"task"}))
                .unwrap()
        }
        let good = bead("ready");
        let mut needs = bead("needs");
        needs.labels.push("needs-you".into());
        let mut retro = bead("retro");
        retro.labels.push("retro".into());
        // Agents' own pull never takes these, so a new agent would find nothing it may do.
        let mut very_high = bead("very-high");
        very_high.labels.push("risk:very-high".into());
        let mut access = bead("access");
        access.labels.push("needs-access".into());
        let mut human = bead("human");
        human.labels.push("human-only".into());
        let mut ticket = bead("ticket");
        ticket.labels.push("ticket".into());
        let mut idea = bead("idea");
        idea.labels.push("yoke:idea".into());
        let mut epic = bead("epic");
        epic.issue_type = "epic".into();
        let mut assigned = bead("assigned");
        assigned.assignee = Some("Finch".into());
        let mut blocked = bead("blocked");
        blocked.dependencies =
            serde_json::from_value(serde_json::json!([{"depends_on_id":"needs","type":"blocks"}]))
                .unwrap();
        assert_eq!(
            ready(&[
                good, needs, retro, very_high, access, human, ticket, idea, epic, assigned, blocked
            ]),
            1
        );
        // A task under an epic held for one reading waits with it.
        let mut held = bead("held-epic");
        held.issue_type = "epic".into();
        held.labels.push("one-reading".into());
        let mut under = bead("under");
        under.parent = Some("held-epic".into());
        assert_eq!(ready(&[held, under, bead("free")]), 1);
    }
    #[test]
    fn ready_queue_counts_a_split_tasks_ready_children_and_not_the_task() {
        let bead = |id: &str, parent: Option<&str>| -> crate::beads::Bead {
            serde_json::from_value(
                serde_json::json!({"id":id,"status":"open","issue_type":"task","parent":parent}),
            )
            .unwrap()
        };
        let split = bead("split", None);
        let (one, two) = (bead("s.1", Some("split")), bead("s.2", Some("split")));
        assert_eq!(ready(&[split.clone(), one, two]), 2);
        assert_eq!(ready(&[split]), 1);
    }
    #[test]
    fn a_new_install_staffs_by_default_and_turning_it_off_lasts() {
        let d = tempfile::tempdir().unwrap();
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        Runner::new(d.path()).tick(&w, 100).unwrap();
        assert_eq!(w.calls.borrow().len(), 1, "it hired without being asked");
        assert!(Runner::new(d.path()).state().unwrap().enabled);

        // Off before anything was added or logged: only the saved choice says so.
        let d = tempfile::tempdir().unwrap();
        w.calls.borrow_mut().clear();
        Runner::new(d.path()).set(false).unwrap();
        Runner::new(d.path()).tick(&w, 100).unwrap();
        Runner::new(d.path()).keep(BTreeSet::new()).unwrap();
        assert!(!Runner::new(d.path()).state().unwrap().enabled);
        assert!(w.calls.borrow().is_empty());

        // Undo turns it off too, even of a researcher, which is kept with staffing on or off.
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let mut s = r.state().unwrap();
        s.last = Some(Change {
            researcher: true,
            ..pick(&mut State::default(), &[host()], 0).unwrap()
        });
        r.save(&s).unwrap();
        assert!(r.undo(&w, 100).is_err(), "the agent is gone");
        assert!(!r.state().unwrap().enabled);
    }
    #[test]
    fn a_file_from_before_the_default_is_on_unless_staffing_was_turned_off() {
        // What v0.1.33 saved every minute with the switch never touched.
        const OFF: &str = r#"{"enabled":false,"note":"Added researcher-1 (codex)","last":LAST,"pending":null,"kept":[],"managed":MANAGED,"idle_since":{},"changed":{"local":100},"observed":100}"#;
        const RESEARCHER: &str = r#"{"project":"p","host":"local","name":"researcher-1","backend":"codex","hire":true,"work":false,"reviewer":false,"researcher":true,"owner_since":null,"at":100}"#;
        const BUILDER: &str = r#"{"project":"p","host":"local","name":"Atlas","backend":"codex","hire":true,"work":false,"reviewer":false,"owner_since":null,"at":90}"#;
        let logged = |c: &str| format!("{{\"change\":{c},\"outcome\":\"confirmed\"}}\n");
        let enabled = |last: &str, managed: Option<&str>, log: Option<String>| {
            let d = tempfile::tempdir().unwrap();
            let managed = managed
                .map(|c| format!("{{\"change\":{c},\"owner_since\":41}}"))
                .unwrap_or_default();
            let managed = format!("[{managed}]");
            std::fs::write(
                d.path().join(FILE),
                OFF.replace("LAST", last).replace("MANAGED", &managed),
            )
            .unwrap();
            if let Some(log) = log {
                std::fs::write(d.path().join(LOG), log).unwrap();
            }
            let r = Runner::new(d.path());
            let first = r.state().unwrap().enabled;
            // Saved again, as every pass does, it reads the same.
            r.keep(BTreeSet::new()).unwrap();
            assert_eq!(r.state().unwrap().enabled, first);
            first
        };
        assert!(enabled("null", None, None), "never touched, nothing added");
        assert!(
            enabled(RESEARCHER, Some(RESEARCHER), Some(logged(RESEARCHER))),
            "never touched, with the researcher Yoke keeps"
        );
        let both = logged(BUILDER) + &logged(RESEARCHER);
        assert!(
            !enabled(RESEARCHER, None, Some(both)),
            "a build agent was added"
        );
        assert!(
            !enabled(BUILDER, None, None),
            "the latest change was a build agent"
        );
        assert!(
            !enabled("null", Some(BUILDER), None),
            "a build agent it still manages"
        );
        assert!(
            !enabled("null", None, Some("{".into())),
            "a log it can't read"
        );
    }
    #[test]
    fn staffing_an_update_switched_on_is_announced_until_the_person_answers() {
        const OFF: &str = r#"{"enabled":false,"note":"","last":null,"pending":null}"#;
        let w = Fake {
            paused: std::cell::Cell::new(false),
            fail: false,
            calls: Default::default(),
        };
        let from = |file: Option<&str>| {
            let d = tempfile::tempdir().unwrap();
            if let Some(file) = file {
                std::fs::write(d.path().join(FILE), file).unwrap();
            }
            d
        };
        // As the window reads it, after a restart.
        let owed = |d: &tempfile::TempDir| {
            let s = Runner::new(d.path()).state().unwrap();
            serde_json::to_value(shown(s, None)).unwrap()["announce"] == true
        };

        // Still owed after a pass that saves the switch and adds an agent, and after a Keep.
        let d = from(Some(OFF));
        assert!(owed(&d));
        Runner::new(d.path()).tick(&w, 100).unwrap();
        assert_eq!(w.calls.borrow().len(), 1);
        Runner::new(d.path()).keep(BTreeSet::new()).unwrap();
        assert!(owed(&d), "nobody has closed it");
        // Closed once, it stays closed, and staffing stays on.
        Runner::new(d.path()).announced().unwrap();
        Runner::new(d.path()).tick(&w, 160).unwrap();
        assert!(!owed(&d));
        assert!(Runner::new(d.path()).state().unwrap().enabled);

        // Closed before anything else saved the file.
        let d = from(Some(OFF));
        Runner::new(d.path()).announced().unwrap();
        assert!(!owed(&d));
        assert!(Runner::new(d.path()).state().unwrap().enabled);

        // The person found the switch themselves.
        for enabled in [true, false] {
            let d = from(Some(OFF));
            Runner::new(d.path()).set(enabled).unwrap();
            assert!(!owed(&d), "set to {enabled}");
        }
        let d = from(Some(OFF));
        assert!(Runner::new(d.path()).undo(&w, 100).is_err());
        assert!(!owed(&d), "Undo turned it off");

        // Projects but no file, as v0.1.29 left it: owed from its first launch, closed for good.
        let projects = |d: &tempfile::TempDir| {
            std::fs::write(d.path().join("projects.json"), "[]").unwrap();
        };
        let d = from(None);
        projects(&d);
        Runner::launch(d.path());
        assert!(owed(&d), "an older install with no file");
        Runner::launch(d.path()).announced().unwrap();
        Runner::launch(d.path());
        assert!(!owed(&d));
        // The same, with a log that says it had been on.
        let d = from(None);
        projects(&d);
        std::fs::write(d.path().join(LOG), "{").unwrap();
        Runner::launch(d.path());
        assert!(!owed(&d), "left off with no file");
        // A file that is there is left to `state`.
        let d = from(Some(OFF));
        Runner::launch(d.path());
        assert!(owed(&d));

        // Nothing changed for these.
        let d = from(None);
        Runner::launch(d.path());
        projects(&d);
        Runner::launch(d.path());
        assert!(!owed(&d), "a new install, its first project added since");
        let on = OFF.replace("false", "true");
        assert!(!owed(&from(Some(&on))), "already on");
        let chosen = OFF.replace("{", r#"{"chosen":true,"#);
        assert!(!owed(&from(Some(&chosen))), "turned off");
        let d = from(Some(OFF));
        std::fs::write(d.path().join(LOG), "{").unwrap();
        assert!(!owed(&d), "left off");
    }
    #[test]
    fn off_acknowledges_but_does_not_repeat_uncertain_action() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        let mut s = r.set(true).unwrap();
        s.pending = Some(pick(&mut State::default(), &[host()], 0).unwrap());
        r.save(&s).unwrap();
        let off = r.set(false).unwrap();
        assert!(!off.enabled);
        assert!(off.pending.is_none());
        assert!(r.set(true).unwrap().last.is_none());
    }
}
