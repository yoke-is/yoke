//! Opt-in staffing, bounded once per host and never interrupting a working agent.
use crate::bridge::{AgentState, KitchenBridge};
use crate::store::{self, Project};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const EVERY: Duration = Duration::from_secs(60);
const COOLDOWN: i64 = 300;
const IDLE: i64 = 600;
const FILE: &str = "autoscaler.json";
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
    #[serde(default)]
    observed: i64,
}

#[derive(Clone)]
pub(crate) struct Pool {
    project: Project,
    ready: usize,
    agents: Vec<AgentState>,
    owned: BTreeMap<String, u64>,
    reserved: BTreeSet<String>,
    available: BTreeSet<String>,
}
pub(crate) struct Host {
    name: String,
    capacity: usize,
    idle: f64,
    count: usize,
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
fn free(a: &AgentState) -> bool {
    matches!(a.role.as_str(), "cook" | "eng" | "")
        && !a.name.to_ascii_lowercase().starts_with("reviewer")
        && a.state == "idle"
        && a.active.is_none()
        && a.queued == Some(0)
        && a.blocked.is_none()
        && a.paused.is_none()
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
                && !b.labels.iter().any(|l| l == "retro" || l == "needs-you")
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
            && m.change.name == a.name
            && a.backend.as_deref() == Some(m.change.backend.as_str())
            && pool.owned.get(&a.name) == Some(&m.owner_since)
    })
}
fn pick(state: &mut State, hosts: &[Host], now: i64) -> Option<Change> {
    let mut idle = BTreeMap::new();
    for h in hosts {
        for p in &h.pools {
            for a in &p.agents {
                if free(a) && managed(state, p, a) {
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
        for p in &h.pools {
            if p.ready > 0 && h.idle >= 35.0 && h.count <= h.capacity {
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
                        owner_since: p.owned.get(&a.name).copied(),
                        at: now,
                    });
                }
            }
        }
        // Shrink only our own agents, after a sustained idle interval. Low CPU alone never adds staff.
        for p in &h.pools {
            for a in &p.agents {
                if free(a)
                    && managed(state, p, a)
                    && !state.kept.contains(&format!("{}:{}", p.project.id, a.name))
                    && state
                        .idle_since
                        .get(&key(&p.project.id, &a.name))
                        .is_some_and(|at| now.saturating_sub(*at) >= IDLE)
                    && (p.ready == 0 || h.count > h.capacity || h.idle < 15.0)
                {
                    return Some(Change {
                        project: p.project.id.clone(),
                        host: h.name.clone(),
                        name: a.name.clone(),
                        backend: a.backend.clone()?,
                        hire: false,
                        work: false,
                        owner_since: p.owned.get(&a.name).copied(),
                        at: now,
                    });
                }
            }
        }
        if h.count >= h.capacity || h.idle < 35.0 {
            continue;
        }
        // Prefer the largest unmet queue; one action globally per pass also gives builds time to settle.
        let Some(p) = h
            .pools
            .iter()
            .filter(|p| {
                !p.available.is_empty() && p.ready > p.agents.iter().filter(|a| free(a)).count()
            })
            .max_by_key(|p| {
                p.ready
                    .saturating_sub(p.agents.iter().filter(|a| free(a)).count())
            })
        else {
            continue;
        };
        let Some(name) = include_str!("../agent-names.txt")
            .lines()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .find(|n| !p.reserved.contains(&n.to_ascii_lowercase()))
        else {
            continue;
        };
        return Some(Change {
            project: p.project.id.clone(),
            host: h.name.clone(),
            name: name.into(),
            backend: if p.available.contains("codex")
                && (h.codex <= h.claude || !p.available.contains("claude"))
            {
                "codex"
            } else {
                "claude"
            }
            .into(),
            hire: true,
            work: false,
            owner_since: None,
            at: now,
        });
    }
    None
}

pub struct Runner {
    dir: PathBuf,
    lock: Mutex<()>,
}
impl Runner {
    pub(crate) fn new(dir: &Path) -> Self {
        Self {
            dir: dir.into(),
            lock: Mutex::new(()),
        }
    }
    pub(crate) fn state(&self) -> Result<State> {
        store::read_json(&self.dir.join(FILE))
            .map(|s| s.unwrap_or_default())
            .map_err(|e| e.to_string())
    }
    fn save(&self, state: &State) -> Result<()> {
        store::write_json(&self.dir.join(FILE), state).map_err(|e| e.to_string())
    }
    pub(crate) fn set(&self, enabled: bool) -> Result<State> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        s.enabled = enabled;
        if !enabled {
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
            .open(self.dir.join("autoscaler-actions.jsonl"))
            .map_err(|e| e.to_string())?;
        writeln!(
            f,
            "{}",
            serde_json::json!({"change":change,"outcome":outcome})
        )
        .map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())
    }
    pub(crate) fn tick(&self, world: &dyn World, now: i64) -> Result<()> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        if !s.enabled || world.paused() {
            return Ok(());
        }
        if s.pending.is_some() {
            return Err("A staffing outcome is unknown. Check the swarm before switching automatic staffing off and on.".into());
        }
        let hosts = world.snapshot(&s)?;
        if now < s.observed || now.saturating_sub(s.observed) > 120 {
            s.idle_since.clear();
        }
        s.observed = now;
        let change = pick(&mut s, &hosts, now);
        self.save(&s)?;
        if let Some(c) = change {
            self.apply(world, &mut s, c)?;
        }
        Ok(())
    }
    fn apply(&self, world: &dyn World, s: &mut State, c: Change) -> Result<()> {
        if world.paused() {
            return Err("Automatic staffing is paused by Stop, guest mode, or Autonomy.".into());
        }
        s.pending = Some(c.clone());
        s.changed.insert(c.host.clone(), c.at);
        self.save(s)?;
        self.audit(&c, "attempted")?;
        let result = world.apply(&c);
        match result {
            Ok(owner_since) => {
                if !c.work {
                    s.managed
                        .retain(|m| m.change.project != c.project || m.change.name != c.name);
                    if let Some(owner_since) = owner_since {
                        s.managed.push(Managed {
                            change: c.clone(),
                            owner_since,
                        });
                    }
                }
                s.note = format!(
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
                if !c.work {
                    s.last = Some(c.clone());
                }
                s.pending = None;
                self.audit(&c, "confirmed")?;
                self.save(s)
            }
            Err(e) => {
                s.note="Staffing stopped. Check this Mac's runtime sign-in and agent list before switching it off and on.".into();
                self.audit(&c, "unconfirmed")?;
                self.save(s)?;
                Err(e)
            }
        }
    }
    pub(crate) fn undo(&self, world: &dyn World, now: i64) -> Result<State> {
        let _lock = self.lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.state()?;
        s.enabled = false;
        self.save(&s)?;
        if s.pending.is_some() {
            return Err("Check the uncertain staffing outcome before undoing.".into());
        }
        let mut c = s.last.clone().ok_or("No staffing change to undo")?;
        // A newly busy or replaced agent cannot be removed by Undo.
        if c.hire {
            let hosts = world.snapshot(&s)?;
            let safe = hosts.iter().flat_map(|h| &h.pools).any(|p| {
                p.project.id == c.project
                    && p.agents
                        .iter()
                        .any(|a| a.name == c.name && free(a) && managed(&s, p, a))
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
            s.managed
                .iter()
                .find(|m| m.change.project == c.project && m.change.name == c.name)
                .map(|m| m.owner_since)
        };
        c.at = now;
        self.apply(world, &mut s, c)?;
        s.last = None;
        self.save(&s)?;
        Ok(s)
    }
}

pub struct Live<'a> {
    pub b: &'a KitchenBridge,
    pub paused: &'a dyn Fn() -> bool,
}
pub(crate) trait World {
    fn paused(&self) -> bool;
    fn snapshot(&self, state: &State) -> Result<Vec<Host>>;
    fn apply(&self, change: &Change) -> Result<Option<u64>>;
}
impl Live<'_> {
    fn runtime_ready(&self, p: &Project, backend: &str) -> bool {
        if self.paused() {
            return false;
        }
        let script = format!(
            "set -- {} {} ''\n{}",
            crate::quote::sh_quote(backend),
            crate::quote::sh_quote(&p.folder),
            crate::agents::HIRE_CHECK
        );
        self.b
            .run_script(&p.kitchen.host, &script)
            .is_ok_and(|o| o.success())
    }

    fn work_ready(&self, p: &Project) -> Result<bool> {
        let script = format!(
            r#"cd {} || exit 1
u=$(git remote get-url origin 2>/dev/null || true)
case "$u" in *github.com*) gh auth status >/dev/null 2>&1 ;; *) exit 0 ;; esac"#,
            crate::quote::sh_quote(&p.folder)
        );
        self.b
            .run_script(&p.kitchen.host, &script)
            .map(|o| o.success())
            .map_err(|e| e.to_string())
    }
    fn ticket(&self, p: &Project, name: &str) -> Result<()> {
        self.b.send_ticket_with(p,name,"Run bd prime. Claim ready, unassigned tasks that do not need a person and are not retros. Read each task, implement and verify it, then continue to the next ready task. If no task is ready, report idle without changing any other agent.",None,&self.b.host_author()).map(|_|()).map_err(|e|e.to_string())
    }
}
impl World for Live<'_> {
    fn paused(&self) -> bool {
        (self.paused)()
            || crate::risk::load(self.b.store().dir())
                .map_or(true, |r| r.action_threshold() <= crate::risk::Level::Medium)
    }
    fn snapshot(&self, _state: &State) -> Result<Vec<Host>> {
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
                        &["/bin/sh".into(), "-c".into(), crate::capacity::PROBE.into()],
                        Duration::from_secs(10),
                    )
                    .map_err(|e| e.to_string())?;
                if !metrics.success() {
                    return Err("CPU probe failed".into());
                }
                let v: Vec<f64> = metrics
                    .stdout
                    .split_whitespace()
                    .map(str::parse)
                    .collect::<std::result::Result<_, _>>()
                    .map_err(|_| "CPU probe invalid")?;
                if v.len() != 4
                    || !v.iter().all(|n| n.is_finite())
                    || !(0.0..=100.0).contains(&v[3])
                    || !(0.0..=100.0).contains(&v[2])
                {
                    return Err("CPU probe incomplete".into());
                }
                let mut h = Host {
                    name: host.clone(),
                    capacity: budget(v[0], v[1]).ok_or("Capacity unavailable")?,
                    idle: if v[2] < 20.0 { 0.0 } else { v[3] },
                    count: 0,
                    codex: 0,
                    claude: 0,
                    pools: Vec::new(),
                };
                let kitchens = self.b.list_kitchens(&host).map_err(|e| e.to_string())?;
                for k in kitchens.into_iter().filter(|k| k.running) {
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
                    if !self.work_ready(p)? {
                        continue;
                    }
                    let beads = crate::beads::list(self.b, p).map_err(|e| e.to_string())?;
                    let mut reserved: BTreeSet<_> = roster
                        .agents
                        .iter()
                        .map(|a| a.name.to_ascii_lowercase())
                        .collect();
                    for p in &projects {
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
                    h.pools.push(Pool {
                        project: p.clone(),
                        ready: ready(&beads),
                        agents: roster.agents,
                        owned: owners
                            .projects
                            .get(&p.id)
                            .into_iter()
                            .flat_map(|m| m.iter())
                            .filter(|(_, o)| Some(&o.who) == me.as_ref())
                            .map(|(n, o)| (n.clone(), o.since))
                            .collect(),
                        available: if ready(&beads) > 0 {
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
                Err(e) => crate::applog::write(&format!("Automatic staffing skipped {host}: {e}")),
            }
        }
        Ok(hosts)
    }
    fn apply(&self, c: &Change) -> Result<Option<u64>> {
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
        if !c.hire {
            let owners = crate::owners::load(self.b.store()).map_err(|e| e.to_string())?;
            let owner = owners.projects.get(&p.id).and_then(|m| m.get(&c.name));
            if !owner.is_some_and(|o| {
                Some(o.since) == c.owner_since
                    && Some(o.who.clone()) == crate::owners::current(self.b)
            }) {
                return Err("That agent's owner has changed".into());
            }
        }
        if c.work {
            let roster = self.b.status(&p).map_err(|e| e.to_string())?;
            if !roster.agents.iter().any(|a| a.name == c.name && free(a)) {
                return Err("Agent is no longer idle".into());
            }
            if self.paused() {
                return Err("Staffing is paused".into());
            }
            self.ticket(&p, &c.name)?;
            return Ok(None);
        }
        if c.hire {
            // Work on a GitHub checkout needs that Mac's own GitHub sign-in; plain folders do not.
            if !self.work_ready(&p)? {
                return Err("This Mac needs its GitHub sign-in before taking work.".into());
            }
            if self.paused() {
                return Err("Staffing is paused".into());
            }
            let profile = crate::agents::Profile::default();
            match crate::agents::hire(self.b, &p, &c.name, &p.folder, &c.backend, None, &profile)
                .map_err(|e| e.to_string())?
            {
                crate::agents::Hire::Hired => {}
                crate::agents::Hire::Problem { message, .. } => return Err(message),
            }
            crate::owners::hired(
                self.b.store(),
                &p.id,
                &c.name,
                crate::owners::current(self.b),
            )
            .map_err(|e| e.to_string())?;
            crate::hired_on::hired(self.b.store(), &p.id, &c.name, None)
                .map_err(|e| e.to_string())?;
            let since = crate::owners::load(self.b.store())
                .map_err(|e| e.to_string())?
                .projects
                .get(&p.id)
                .and_then(|m| m.get(&c.name))
                .map(|o| o.since)
                .ok_or("Agent started but its owner could not be confirmed")?;
            if !self.paused() {
                self.ticket(&p, &c.name)?;
            }
            Ok(Some(since))
        } else {
            let roster = self.b.status(&p).map_err(|e| e.to_string())?;
            if !roster.agents.iter().any(|a| a.name == c.name && free(a)) {
                return Err("Agent is no longer idle".into());
            }
            if self.paused() {
                return Err("Staffing is paused".into());
            }
            crate::agents::clock_out(self.b, &p, &c.name, false).map_err(|e| e.to_string())?;
            crate::owners::retired(self.b.store(), &p.id, &c.name).map_err(|e| e.to_string())?;
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        fn apply(&self, c: &Change) -> Result<Option<u64>> {
            self.calls.borrow_mut().push(c.clone());
            if self.fail {
                Err("uncertain".into())
            } else {
                Ok(Some(42))
            }
        }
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
        r.tick(&w, 100).unwrap();
        assert!(w.calls.borrow().is_empty());
        r.set(true).unwrap();
        w.paused.set(true);
        r.tick(&w, 100).unwrap();
        assert!(w.calls.borrow().is_empty());
        w.paused.set(false);
        assert!(r.tick(&w, 100).is_err());
        assert_eq!(w.calls.borrow().len(), 1);
        assert!(r.tick(&w, 1000).is_err());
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
            agents: vec![],
            owned: BTreeMap::new(),
            reserved: BTreeSet::new(),
            available: BTreeSet::from(["codex".into(), "claude".into()]),
        }
    }
    fn host() -> Host {
        Host {
            name: "local".into(),
            capacity: 18,
            idle: 60.0,
            count: 2,
            codex: 1,
            claude: 1,
            pools: vec![pool("p", 3)],
        }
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
    impl Host {
        fn clone_for_test(&self) -> Self {
            Self {
                name: self.name.clone(),
                capacity: self.capacity,
                idle: self.idle,
                count: self.count,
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
        h.idle = 34.0;
        assert!(pick(&mut State::default(), &[h], 100).is_none());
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
    fn ready_queue_excludes_people_retros_epics_assigned_and_blocked_tasks() {
        fn bead(id: &str) -> crate::beads::Bead {
            serde_json::from_value(serde_json::json!({"id":id,"status":"open","issue_type":"task"}))
                .unwrap()
        }
        let good = bead("ready");
        let mut needs = bead("needs");
        needs.labels.push("needs-you".into());
        let mut retro = bead("retro");
        retro.labels.push("retro".into());
        let mut epic = bead("epic");
        epic.issue_type = "epic".into();
        let mut assigned = bead("assigned");
        assigned.assignee = Some("Finch".into());
        let mut blocked = bead("blocked");
        blocked.dependencies =
            serde_json::from_value(serde_json::json!([{"depends_on_id":"needs","type":"blocks"}]))
                .unwrap();
        assert_eq!(ready(&[good, needs, retro, epic, assigned, blocked]), 1);
    }
    #[test]
    fn disabled_by_default_and_off_acknowledges_but_does_not_repeat_uncertain_action() {
        let d = tempfile::tempdir().unwrap();
        let r = Runner::new(d.path());
        assert!(!r.state().unwrap().enabled);
        let mut s = r.set(true).unwrap();
        s.pending = Some(pick(&mut State::default(), &[host()], 0).unwrap());
        r.save(&s).unwrap();
        let off = r.set(false).unwrap();
        assert!(!off.enabled);
        assert!(off.pending.is_none());
        assert!(r.set(true).unwrap().last.is_none());
    }
}
