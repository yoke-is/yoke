//! Moving agents paused on a usage limit, or still running on an account that
//! reached the host's switch threshold, to another signed-in account of the
//! same person, one agent at a time. The automatic watcher and the banner's
//! "Move paused agents" button both run [`move_next`]; each move is written to
//! `limit-moves.jsonl` with its old and new account labels (never an email or a
//! token), and is undone by moving the agent back the same way.
//!
//! Only Claude agents move: a Codex agent's conversation lives in its own
//! CODEX_HOME, and every Codex agent runs on this Mac's Codex login for now.

use crate::accounts::{self, AccountView};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::owners::Who;
use crate::spend::Listed;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Write;

const LOG: &str = "limit-moves.jsonl";

/// An agent's usage on its account must be under this for it to take a moved agent.
const ROOM_BELOW: f64 = 80.0;

/// The share of an account's limit at which the watcher moves its running agents, unless the
/// host picked another or turned it off in Settings.
pub const SWITCH_AT_DEFAULT: u8 = 90;

/// The thresholds Settings offers; 0 is off.
pub const SWITCH_AT_CHOICES: [u8; 6] = [0, 70, 80, 85, 90, 95];

/// One agent as the planner sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct Cook {
    pub project: String,
    pub name: String,
    pub backend: Option<String>,
    /// Saved account id; `None` is this Mac's own login.
    pub account: Option<String>,
    /// Kitchen's pause reason, when it is paused.
    pub paused: Option<String>,
    /// The ticket it was working on.
    pub active: Option<String>,
    /// Whether moving it now cuts no work off ([`free_to_move`]).
    pub free: bool,
    /// Whose agent it is; `None` when Yoke hasn't recorded one.
    pub owner: Option<Who>,
}

/// A move [`pick`] chose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Move {
    pub project: String,
    pub cook: String,
    pub from: String,
    pub from_label: String,
    pub to: String,
    pub to_label: String,
    #[serde(default)]
    pub active: Option<String>,
    /// The agent's name after the move, when a replacement took over under a new one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renamed: Option<String>,
    /// How full the old account was, in percent, when a still-running agent was moved off it at
    /// the switch threshold; `None` for an agent paused on its limit and for a move back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_percent: Option<u8>,
}

impl Move {
    /// What the agent is called once this move is done.
    pub fn name_after(&self) -> &str {
        self.renamed.as_deref().unwrap_or(&self.cook)
    }
}

/// Kitchen's pause reasons for a plan, spend or rate limit: the CLI's error type
/// leads the text ("rate_limit: …") or is quoted in it as JSON. Other errors
/// that mention a limit ("exceed context limit") are not limits, and the
/// banner (`limitBannerLogic.ts`) counts the same ones: both test against
/// `src/limitPauseCases.json`.
pub fn is_limit_pause(reason: &str) -> bool {
    const TYPES: [&str; 2] = ["rate_limit", "billing_error"];
    TYPES.iter().any(|t| {
        let lead = reason.strip_prefix(t).is_some_and(|rest| {
            !rest
                .chars()
                .next()
                .is_some_and(|c| c.is_alphanumeric() || c == '_')
        });
        lead || reason.contains(&format!("\"{t}\""))
    })
}

fn account_of(c: &Cook) -> String {
    c.account
        .clone()
        .unwrap_or_else(|| accounts::default_id("claude"))
}

/// The share of its most-used window still running at `now`; `None` with no reading.
fn used(a: &AccountView, now: i64) -> Option<f64> {
    let m = a.meter.as_ref()?;
    Some(
        m.windows
            .iter()
            .filter(|w| w.resets_at > now)
            .map(|w| w.used_percent)
            .fold(0.0, f64::max),
    )
}

/// How full `a` is at `now`: its most-used running window or its monthly spend cap, whichever
/// is fuller; `None` with neither read.
fn fullness(a: &Listed, now: i64) -> Option<f64> {
    let spend = a.spend.and_then(|s| s.used_percent);
    match (used(&a.view, now), spend) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (x, y) => x.or(y),
    }
}

/// [`pick_at`] without the switch threshold: only agents paused on a limit.
pub fn pick(cooks: &[Cook], accts: &[Listed], me: Option<&Who>, now: i64) -> Option<Move> {
    pick_at(cooks, accts, me, now, None)
}

/// The next agent to move and where, or `None`. A candidate is a Claude agent
/// whose owner is `me` and that is paused on a limit or, with `switch_at` set, still
/// running on an account at least that full and [`Cook::free`] (paused ones first, then
/// the fullest account's). It goes to another signed-in Claude account with room (most room
/// first, an unread one last), never one whose monthly spend cap is as full as a
/// window without room, nor one whose agents are paused on a limit too, and never
/// one whose signed-in email changed from the one Yoke first saw there (someone
/// else's login). With `switch_at` set, room also means under that threshold, so a
/// moved agent never lands where it would be moved again.
pub fn pick_at(
    cooks: &[Cook],
    accts: &[Listed],
    me: Option<&Who>,
    now: i64,
    switch_at: Option<f64>,
) -> Option<Move> {
    let me = me?;
    let room = switch_at.map_or(ROOM_BELOW, |s| s.min(ROOM_BELOW));
    let hit: Vec<&Cook> = cooks
        .iter()
        .filter(|c| c.paused.as_deref().is_some_and(is_limit_pause))
        .collect();
    let full: BTreeSet<String> = hit.iter().map(|c| account_of(c)).collect();
    let fullness_of = |c: &Cook| {
        let id = account_of(c);
        accts
            .iter()
            .find(|a| a.view.account.id == id)
            .and_then(|a| fullness(a, now))
    };
    let mut over: Vec<(&Cook, f64)> = match switch_at {
        Some(at) => cooks
            .iter()
            .filter(|c| c.paused.is_none() && c.free)
            .filter_map(|c| fullness_of(c).filter(|f| *f >= at).map(|f| (c, f)))
            .collect(),
        None => Vec::new(),
    };
    over.sort_by(|x, y| y.1.total_cmp(&x.1));
    let mut targets: Vec<(&AccountView, f64)> = accts
        .iter()
        .filter(|a| {
            a.spend
                .and_then(|s| s.used_percent)
                .is_none_or(|p| p < room)
        })
        .map(|a| &a.view)
        .filter(|a| a.account.provider == "claude" && a.logged_in && a.warning.is_none())
        .filter(|a| !full.contains(&a.account.id))
        .filter_map(|a| match used(a, now) {
            Some(u) if u < room => Some((a, u)),
            Some(_) => None,
            None => Some((a, f64::INFINITY)),
        })
        .collect();
    targets.sort_by(|x, y| x.1.total_cmp(&y.1));
    let to = targets.first()?.0;
    let movable = |c: &Cook| {
        c.backend.as_deref().unwrap_or("claude") == "claude"
            && c.owner.as_ref().is_some_and(|o| same_person(o, me))
    };
    let (cook, at_percent) = match hit.into_iter().find(|c| movable(c)) {
        Some(c) => (c, None),
        None => over
            .into_iter()
            .find(|(c, _)| movable(c))
            .map(|(c, f)| (c, Some(f.round().clamp(0.0, 100.0) as u8)))?,
    };
    let from = account_of(cook);
    let from_label = accts
        .iter()
        .find(|a| a.view.account.id == from)
        .map_or_else(|| from.clone(), |a| a.view.account.label.clone());
    Some(Move {
        project: cook.project.clone(),
        cook: cook.name.clone(),
        from,
        from_label,
        to: to.account.id.clone(),
        to_label: to.account.label.clone(),
        active: cook.active.clone(),
        renamed: None,
        at_percent,
    })
}

/// A signed-in owner matches by Yoke account; with no sign-in, by this Mac's name.
fn same_person(a: &Who, b: &Who) -> bool {
    match (&a.user_id, &b.user_id) {
        (Some(x), Some(y)) => x == y,
        (None, None) => a.name == b.name,
        _ => false,
    }
}

/// Whether moving `a` now cuts no work off. A replacement ends the old agent, so without an
/// `in_place` move only an agent known to be idle with nothing queued may go; the kitchen's own
/// move waits for the agent to be idle and keeps its queue.
fn free_to_move(a: &crate::bridge::AgentState, in_place: impl FnOnce() -> bool) -> bool {
    (a.state == "idle" && a.active.is_none() && a.queued == Some(0)) || in_place()
}

/// The steps a move takes, so tests can run [`move_next`] without a kitchen.
pub trait Mover {
    /// Whether the global Stop is on.
    fn stopped(&self) -> bool;
    /// Agents (project, name) the watcher leaves where they are ([`held_agents`]).
    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        Ok(BTreeSet::new())
    }
    /// The planner's inputs, read now.
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)>;
    /// The host's switch threshold in percent; `None` when it is off.
    fn switch_at(&self) -> Option<f64> {
        None
    }
    /// Whether `m`'s agent, running when read, has work now that moving it would cut off.
    fn got_work(&self, _m: &Move) -> Result<bool> {
        Ok(false)
    }
    /// Move one agent: kitchen's own move when it has one, else [`rehire`]. Returns the
    /// agent's new name when a replacement took over under one.
    fn apply(&self, m: &Move) -> Result<Option<String>>;
    /// Record the move.
    fn log(&self, m: &Move, how: &str) -> Result<()>;
}

/// What [`move_next`] came to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Outcome {
    Moved { moved: Move },
    Nothing,
    Stopped,
}

/// Move at most one agent. Stop is checked before reading and again just before
/// acting, so a Stop pressed meanwhile still prevents the move. Only the watcher
/// (`auto`) moves running agents at the switch threshold; the Move paused agents
/// button moves paused ones only.
pub fn move_next(m: &dyn Mover, now: i64, how: &str) -> Result<Outcome> {
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let (mut cooks, accts, me) = m.read()?;
    // A person's Move back stands: only their own press of the button moves that agent again.
    if how == "auto" {
        let held = m.held()?;
        cooks.retain(|c| !held.contains(&(c.project.clone(), c.name.clone())));
    }
    let switch_at = if how == "auto" { m.switch_at() } else { None };
    let Some(mv) = pick_at(&cooks, &accts, me.as_ref(), now, switch_at) else {
        return Ok(Outcome::Nothing);
    };
    // Not a failed move, so nothing is logged and a later check tries again.
    if mv.at_percent.is_some() && m.got_work(&mv)? {
        return Ok(Outcome::Nothing);
    }
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let mv = attempt(m, mv)?;
    m.log(&mv, how)?;
    Ok(Outcome::Moved { moved: mv })
}

/// Apply `mv`; a failure is logged, so the watcher leaves that agent alone until a person acts.
fn attempt(m: &dyn Mover, mut mv: Move) -> Result<Move> {
    match m.apply(&mv) {
        Ok(renamed) => {
            mv.renamed = renamed;
            Ok(mv)
        }
        Err(e) => {
            if let Err(le) = m.log(&mv, "failed") {
                eprintln!("yoke: couldn't log a failed move of {}: {le}", mv.cook);
            }
            Err(e)
        }
    }
}

/// Append one line to `limit-moves.jsonl`: when, how (`auto` or `button`), the
/// agent, and its old and new account by id and label.
pub fn log_move(store: &Store, m: &Move, how: &str, at: i64) -> Result<()> {
    let _g = store.lock();
    let mut line = serde_json::json!({
        "at": at, "how": how, "project": m.project, "cook": m.cook,
        "from": m.from, "from_label": m.from_label, "to": m.to, "to_label": m.to_label,
    });
    if let Some(p) = m.at_percent {
        line["at_percent"] = p.into();
    }
    if how == "failed" {
        line["outcome"] = format!("{} {} {}", m.cook, stays(m), m.from_label).into();
    } else {
        line["undo"] = format!("move {} back to {}", m.name_after(), m.from_label).into();
        if let Some(r) = &m.renamed {
            line["renamed"] = r.clone().into();
        }
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))?;
    writeln!(f, "{line}")?;
    Ok(())
}

/// The latest move in the log, offered for Move back; one that is itself a move back isn't.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LastMove {
    pub at: i64,
    #[serde(flatten)]
    pub moved: Move,
}

/// The log's latest move, unless it was a move back. Failed attempts and lines Yoke can't read
/// are skipped.
pub fn last_move(store: &Store) -> Result<Option<LastMove>> {
    let text = match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let Some(line) = text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .find(|v| v["how"] != "failed")
    else {
        return Ok(None);
    };
    if line["how"] == "undo" {
        return Ok(None);
    }
    Ok(serde_json::from_value(line).ok())
}

/// What the banner needs to describe automatic moves and offer an undo.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MoveState {
    pub last: Option<LastMove>,
    pub held: Vec<Held>,
    /// The effective threshold for moving running agents, or 0 when that is off.
    pub switch_at: u8,
}

/// An agent of [`held_agents`].
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Held {
    pub project: String,
    pub cook: String,
}

pub fn move_state(store: &Store, switch_at: u8) -> Result<MoveState> {
    Ok(MoveState {
        last: last_move(store)?,
        held: held_agents(store)?
            .into_iter()
            .map(|(project, cook)| Held { project, cook })
            .collect(),
        switch_at,
    })
}

/// Agents the watcher leaves alone: their latest logged move was a person's move back, or a
/// failed attempt. A person's own press of Move paused agents still moves them.
pub fn held_agents(store: &Store) -> Result<BTreeSet<(String, String)>> {
    let text = match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(e) => return Err(e.into()),
    };
    let mut latest = std::collections::BTreeMap::new();
    for v in text
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
    {
        // A failed attempt left the agent under its old name; a move, under its new one.
        let name = match v["how"].as_str() {
            Some("failed") => v["cook"].as_str(),
            _ => v["renamed"].as_str().or(v["cook"].as_str()),
        };
        if let (Some(p), Some(c)) = (v["project"].as_str(), name) {
            latest.insert(
                (p.to_string(), c.to_string()),
                v["how"] == "undo" || v["how"] == "failed",
            );
        }
    }
    Ok(latest
        .into_iter()
        .filter(|(_, undo)| *undo)
        .map(|(k, _)| k)
        .collect())
}

/// Undo `last`: move its agent from the account it went to back to the one it left. A person
/// asks for this, so the old account needn't have room. Refused when the agent isn't on the new
/// account any more or isn't the signed-in person's; Stop prevents it like any move.
pub fn move_back(m: &dyn Mover, last: &Move) -> Result<Outcome> {
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let (cooks, _, me) = m.read()?;
    let cook = cooks
        .iter()
        .find(|c| {
            c.project == last.project && c.name == last.name_after() && account_of(c) == last.to
        })
        .ok_or_else(|| {
            failed(&format!(
                "{} isn't on \"{}\" any more",
                last.name_after(),
                last.to_label
            ))
        })?;
    let mine = matches!((&cook.owner, &me), (Some(o), Some(me)) if same_person(o, me));
    if !mine {
        return Err(failed(&format!("{} isn't your agent", last.name_after())));
    }
    let back = Move {
        project: last.project.clone(),
        cook: last.name_after().to_string(),
        from: last.to.clone(),
        from_label: last.to_label.clone(),
        to: last.from.clone(),
        to_label: last.from_label.clone(),
        active: cook.active.clone(),
        renamed: None,
        at_percent: None,
    };
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let back = attempt(m, back)?;
    m.log(&back, "undo")?;
    Ok(Outcome::Moved { moved: back })
}

/// Where a move that didn't happen leaves its agent.
fn stays(m: &Move) -> &'static str {
    if m.at_percent.is_some() {
        "stays on"
    } else {
        "stays paused on"
    }
}

/// The ticket a re-hired agent starts with: what it replaces and where to pick up.
pub fn handoff_text(m: &Move) -> String {
    let work = m.active.as_deref().map_or_else(
        || "It had no open ticket.".to_string(),
        |t| format!("Its open ticket was {t}: read that ticket and its notes, then finish it."),
    );
    let why = m.at_percent.map_or_else(
        || "paused on the usage limit of".to_string(),
        |p| format!("had used {p}% of the usage limit of"),
    );
    format!(
        "You take over from {cook}, which {why} account \"{from}\" and was moved to account \"{to}\". {work} Check the git worktree and beads it was using before changing anything.",
        cook = m.cook,
        from = m.from_label,
        to = m.to_label,
    )
}

/// The steps of a move where kitchen can't move an agent in place.
pub trait Hands {
    /// The names of the agents in the project now.
    fn names(&self) -> Result<Vec<String>>;
    /// Hire `name` on the move's new account; `Some` is a problem in plain words.
    fn hire(&self, name: &str) -> Result<Option<String>>;
    /// Retire the agent; unless `working_too`, refuse one that has work now.
    fn retire(&self, name: &str, working_too: bool) -> Result<()>;
    fn hand_off(&self, name: &str, text: &str) -> Result<()>;
}

/// Move `m`'s agent by hiring a replacement on the new account, under a free name, and retiring
/// the old agent only once the replacement is hired and has its hand-off ticket. A failed hire
/// leaves the old agent where it is, and an agent that wasn't paused is kept if it got work
/// while the replacement started. Returns the replacement's name.
pub fn rehire(h: &dyn Hands, m: &Move) -> Result<String> {
    let name = free_name(&m.cook, &h.names()?);
    let stays = |why: String| {
        failed(&format!(
            "{} {} \"{}\": its replacement couldn't start ({why})",
            m.cook,
            stays(m),
            m.from_label
        ))
    };
    match h.hire(&name) {
        Ok(None) => {}
        Ok(Some(problem)) => return Err(stays(problem)),
        Err(e) => return Err(stays(e.to_string())),
    }
    h.hand_off(&name, &handoff_text(m))?;
    h.retire(&m.cook, m.at_percent.is_none()).map_err(|e| {
        failed(&format!(
            "{name} took over, but {} couldn't be retired ({e}); retire it yourself",
            m.cook
        ))
    })?;
    Ok(name)
}

/// A name for a replacement of `cook` that no agent in `taken` has: its base name (without an
/// earlier `-moved` suffix) when free, as after a move back, else `<base>-moved`, `-moved2`, …
pub fn free_name(cook: &str, taken: &[String]) -> String {
    let base = match cook.rfind("-moved") {
        Some(i) if cook[i + 6..].chars().all(|c| c.is_ascii_digit()) && i > 0 => &cook[..i],
        _ => cook,
    };
    let free = |n: &String| !taken.contains(n);
    let mut candidates = std::iter::once(base.to_string()).chain(
        (1..)
            .map(|i| {
                if i == 1 {
                    "-moved".to_string()
                } else {
                    format!("-moved{i}")
                }
            })
            .map(|suffix| {
                let keep = 64usize.saturating_sub(suffix.len()).min(base.len());
                format!("{}{suffix}", &base[..keep])
            }),
    );
    candidates
        .find(|n| free(n))
        .unwrap_or_else(|| base.to_string())
}

/// Whether this kitchen has `kitchen move`.
pub fn has_kitchen_move(b: &KitchenBridge, host: &str, kitchen: &str) -> bool {
    b.kitchen_call(host, kitchen, &["move", "--help"])
        .is_ok_and(|h| h.contains("--account"))
}

/// The error a failed step gives the banner, without raw output.
pub fn failed(what: &str) -> BridgeError {
    BridgeError::Failed(format!("Yoke couldn't move the agent: {what}."))
}

/// Moves agents through the kitchens and records on this Mac.
pub struct Live<'a> {
    pub b: &'a KitchenBridge,
    pub stop: &'a crate::stop::Stop,
}

impl Mover for Live<'_> {
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }

    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        held_agents(self.b.store())
    }

    fn switch_at(&self) -> Option<f64> {
        self.b.config().switch_at().map(f64::from)
    }

    /// Agents of this Mac's projects (saved accounts are for agents on this Mac), with the
    /// account and owner Yoke recorded for each. The Concierge never moves.
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
        let store = self.b.store();
        let mut cooks = Vec::new();
        let projects = store.load_projects()?.unwrap_or_default();
        for p in projects.iter().filter(|p| p.is_local()) {
            let Ok(mut st) = self.b.status(p) else {
                continue;
            };
            crate::hired_on::stamp(store, &p.id, &mut st)?;
            crate::owners::stamp(store, &p.id, &mut st, || None)?;
            // Asked once per swarm, and only when the answer matters: an agent there has work.
            let in_place = std::cell::LazyCell::new(|| {
                self.switch_at().is_some()
                    && (self.b.kitchen_of(p))
                        .is_ok_and(|k| has_kitchen_move(self.b, &k.host, &k.name))
            });
            cooks.extend(
                st.agents
                    .into_iter()
                    .filter(|a| a.role != "sous")
                    .map(|a| Cook {
                        project: p.id.clone(),
                        free: free_to_move(&a, || *in_place),
                        name: a.name,
                        backend: a.backend,
                        account: a.account,
                        paused: a.paused,
                        active: a.active,
                        owner: a.owner.map(|o| Who {
                            name: o.name,
                            user_id: o.user_id,
                        }),
                    }),
            );
        }
        let accts =
            crate::spend::annotate(accounts::list(store, &self.b.cook_usage())?, self.stopped());
        Ok((cooks, accts, crate::owners::current(self.b)))
    }

    fn got_work(&self, m: &Move) -> Result<bool> {
        let p = self.b.store().get_project(&m.project)?;
        let k = self.b.kitchen_of(&p)?;
        let st = self.b.status(&p)?;
        Ok(!st.agents.iter().any(|a| {
            a.name == m.cook && free_to_move(a, || has_kitchen_move(self.b, &k.host, &k.name))
        }))
    }

    fn apply(&self, m: &Move) -> Result<Option<String>> {
        let (b, store) = (self.b, self.b.store());
        let p = store.get_project(&m.project)?;
        let k = b.kitchen_of(&p)?;
        let to = accounts::saved_id(Some(&m.to));
        if has_kitchen_move(b, &k.host, &k.name) {
            // Kitchen resumes the same conversation on the new account once the agent is idle.
            kitchen_move(
                to,
                &m.cook,
                |id| {
                    let acc = accounts::find(store, id)?;
                    let launch = crate::account_launch::launcher_for(store, &acc)?;
                    let root = crate::account_launch::kitchen_root();
                    Ok(crate::account_launch::set_kitchen_account(
                        &root, id, &launch,
                    )?)
                },
                |args| b.kitchen_call(&k.host, &k.name, args).map(drop),
            )?;
            crate::hired_on::hired(store, &m.project, &m.cook, to)?;
            return Ok(None);
        }
        let full = b
            .kitchen_call(&k.host, &k.name, &["status", "--full"])
            .unwrap_or_default();
        let (folder, mut profile) = rehire_profile(&full, &m.cook, &p.folder);
        // An agent on Yoke's own instructions keeps its text; one on a kitchen role has the role's.
        if profile.role.is_none() {
            profile.instructions = crate::instructions::get(b, &p, &m.cook)
                .ok()
                .filter(|i| i.own)
                .map(|i| i.text);
        }
        let hands = LiveHands {
            b,
            project: &p,
            kitchen: &k,
            folder,
            profile,
            to: &m.to,
            owner: crate::owners::current(b),
        };
        rehire(&hands, m).map(Some)
    }

    fn log(&self, m: &Move, how: &str) -> Result<()> {
        log_move(self.b.store(), m, how, now_secs())
    }
}

/// [`Hands`] on a real kitchen, recording the replacement's owner and account as Add agent does.
struct LiveHands<'a> {
    b: &'a KitchenBridge,
    project: &'a crate::store::Project,
    kitchen: &'a crate::store::KitchenRef,
    folder: String,
    profile: crate::agents::Profile,
    to: &'a str,
    owner: Option<Who>,
}

impl Hands for LiveHands<'_> {
    fn names(&self) -> Result<Vec<String>> {
        Ok(self
            .b
            .status(self.project)?
            .agents
            .into_iter()
            .map(|a| a.name)
            .collect())
    }

    fn hire(&self, name: &str) -> Result<Option<String>> {
        let (b, store, id) = (self.b, self.b.store(), &self.project.id);
        let account = Some(self.to);
        match crate::agents::hire_as(b, self.project, name, &self.folder, account, &self.profile)? {
            crate::agents::Hire::Problem { message, .. } => Ok(Some(message)),
            crate::agents::Hire::Hired => {
                crate::owners::hired(store, id, name, self.owner.clone())?;
                crate::hired_on::hired(store, id, name, accounts::saved_id(Some(self.to)))?;
                Ok(None)
            }
        }
    }

    fn retire(&self, name: &str, working_too: bool) -> Result<()> {
        crate::agents::clock_out(self.b, self.project, name, working_too)?;
        let store = self.b.store();
        crate::owners::retired(store, &self.project.id, name)?;
        crate::hired_on::retired(store, &self.project.id, name)
    }

    fn hand_off(&self, name: &str, text: &str) -> Result<()> {
        let k = self.kitchen;
        self.b
            .kitchen_call(&k.host, &k.name, &["ticket", "--", name, text])
            .map(|_| ())
    }
}

/// `kitchen move` for `cook` onto saved account `to`, or onto this Mac's own login when `to`
/// is `None`, which kitchen takes as no `--account` at all. A saved account is named in
/// kitchen's own config first (`register`), as Add agent does, so kitchen can launch it.
fn kitchen_move(
    to: Option<&str>,
    cook: &str,
    register: impl FnOnce(&str) -> Result<()>,
    call: impl FnOnce(&[&str]) -> Result<()>,
) -> Result<()> {
    let mut args = vec!["move"];
    if let Some(id) = to {
        register(id)?;
        args.extend(["--account", id]);
    }
    args.extend(["--", cook]);
    call(&args)
}

/// How a replacement starts like the agent it takes over from, read from `kitchen status
/// --full`: the folder kitchen ran it in (else the project's own folder in Yoke's record, for an
/// older kitchen or a status it can't give), and its kitchen role, model and effort. A role Yoke
/// gave the agent for its own instructions isn't a kitchen role: the replacement gets its own.
fn rehire_profile(
    status_full: &str,
    cook: &str,
    project_folder: &str,
) -> (String, crate::agents::Profile) {
    let v: serde_json::Value = serde_json::from_str(status_full).unwrap_or_default();
    let agent = v["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| &a["agent"])
        .find(|a| a["name"] == cook);
    let text = |key: &str| {
        agent
            .and_then(|a| a[key].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let folder = text("cwd")
        .filter(|c| c.starts_with('/'))
        .unwrap_or_else(|| project_folder.to_string());
    let profile = crate::agents::Profile {
        role: text("role").filter(|r| r != "_default" && r != "sous" && !r.starts_with("yoke-")),
        model: text("model"),
        effort: text("effort"),
        instructions: None,
    };
    (folder, profile)
}

/// The banner's button: move every limit-paused agent that has somewhere to go, one after
/// another, until none is left, Stop is pressed, or a move fails. Returns the moves made.
pub fn move_all(m: &dyn Mover, now: i64, most: usize) -> Result<Vec<Move>> {
    let mut done = Vec::new();
    for _ in 0..most {
        match move_next(m, now, "button")? {
            Outcome::Moved { moved } => done.push(moved),
            Outcome::Nothing | Outcome::Stopped => break,
        }
    }
    Ok(done)
}

/// Unix seconds now.
pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// How often the watcher looks for an agent to move.
pub const WATCH_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{Account, Meter, Window};
    use std::cell::{Cell, RefCell};

    const NOW: i64 = 1_000_000;

    fn me() -> Who {
        Who {
            name: "Dana".into(),
            user_id: Some("u1".into()),
        }
    }

    fn acct(id: &str, label: &str, used: Option<f64>) -> Listed {
        Listed {
            view: view(id, label, used),
            spend: None,
        }
    }

    fn view(id: &str, label: &str, used: Option<f64>) -> AccountView {
        AccountView {
            account: Account {
                id: id.into(),
                provider: "claude".into(),
                label: label.into(),
                dir: if id == "claude-default" {
                    String::new()
                } else {
                    format!("/acc/{id}")
                },
                expected_email: None,
                keychain: false,
                keep_duplicate: false,
                trust_projects: None,
                trusted: Vec::new(),
            },
            logged_in: true,
            email: None,
            warning: None,
            meter: used.map(|u| Meter {
                windows: vec![Window {
                    name: "5h".into(),
                    used_percent: u,
                    resets_at: NOW + 3600,
                }],
                plan: None,
                as_of: NOW,
                source: "kitchen",
            }),
            tap: true,
            pending: false,
            duplicate_of: None,
        }
    }

    fn cook(name: &str, account: Option<&str>, paused: Option<&str>, owner: Option<Who>) -> Cook {
        Cook {
            project: "p".into(),
            name: name.into(),
            backend: Some("claude".into()),
            account: account.map(str::to_string),
            paused: paused.map(str::to_string),
            active: Some("t1".into()),
            free: true,
            owner,
        }
    }

    const SPEND: &str = "rate_limit: You've hit your monthly spend limit";

    #[test]
    fn only_limit_errors_count_as_limit_pauses() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../src/limitPauseCases.json")).unwrap();
        for (key, want) in [("limit", true), ("notLimit", false)] {
            let reasons = cases[key].as_array().unwrap();
            assert!(!reasons.is_empty());
            for r in reasons {
                let r = r.as_str().unwrap();
                assert_eq!(is_limit_pause(r), want, "{r}");
            }
        }
    }

    #[test]
    fn moves_a_limit_paused_agent_to_the_roomiest_other_account() {
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(60.0)),
            acct("s", "Spare", Some(10.0)),
            acct("u", "Unread", None),
        ];
        let m = pick(
            &[cook("eng", None, Some(SPEND), Some(me()))],
            &accts,
            Some(&me()),
            NOW,
        )
        .unwrap();
        assert_eq!(
            (m.cook.as_str(), m.from.as_str(), m.to.as_str()),
            ("eng", "claude-default", "s")
        );
        assert_eq!(
            (m.from_label.as_str(), m.to_label.as_str()),
            ("Main", "Spare")
        );
    }

    #[test]
    fn skips_an_account_whose_monthly_spend_cap_is_full() {
        let spent = |id: &str, label: &str, used: f64, spend: Option<f64>| {
            let mut a = acct(id, label, Some(used));
            a.spend = Some(crate::spend::Spend {
                used_percent: spend,
                as_of: NOW,
            });
            a
        };
        let eng = [cook("eng", None, Some(SPEND), Some(me()))];
        // Spare's 5-hour window has reset, but its monthly cap is at the room threshold.
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(60.0)),
            spent("s", "Spare", 10.0, Some(ROOM_BELOW)),
        ];
        let m = pick(&eng, &accts, Some(&me()), NOW).unwrap();
        assert_eq!(m.to, "w");
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            spent("s", "Spare", 10.0, Some(99.0)),
        ];
        assert_eq!(pick(&eng, &accts, Some(&me()), NOW), None);
        // An unknown spend reading doesn't count as full, as in the banner.
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            spent("s", "Spare", 10.0, None),
        ];
        assert_eq!(pick(&eng, &accts, Some(&me()), NOW).unwrap().to, "s");
    }

    #[test]
    fn never_moves_to_another_persons_account_or_someone_elses_agent() {
        let mut other_login = acct("w", "Work", Some(5.0));
        other_login.view.warning = Some("signed in as someone else".into());
        let accts = [acct("claude-default", "Main", Some(100.0)), other_login];
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(me()))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );

        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(5.0)),
        ];
        let guest = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(guest))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), None)],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(me()))],
                &accts,
                None,
                NOW
            ),
            None
        );
    }

    #[test]
    fn skips_full_accounts_codex_agents_and_pauses_that_arent_limits() {
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(5.0)),
            acct("b", "Busy", Some(85.0)),
        ];
        // Work has an agent paused on its limit too, so it has no room whatever it reads.
        let both = [
            cook("eng", None, Some(SPEND), Some(me())),
            cook("qa", Some("w"), Some(SPEND), Some(me())),
        ];
        assert_eq!(pick(&both, &accts, Some(&me()), NOW), None);
        let mut codex = cook("cx", None, Some(SPEND), Some(me()));
        codex.backend = Some("codex".into());
        assert_eq!(pick(&[codex], &accts, Some(&me()), NOW), None);
        assert_eq!(
            pick(
                &[cook("eng", None, Some("waiting for login"), Some(me()))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
    }

    struct Fake {
        held: BTreeSet<(String, String)>,
        stop_after_read: bool,
        stop: Cell<bool>,
        applied: RefCell<Vec<Move>>,
        logged: RefCell<Vec<String>>,
    }

    impl Mover for Fake {
        fn stopped(&self) -> bool {
            self.stop.get()
        }
        fn held(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.held.clone())
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            if self.stop_after_read {
                self.stop.set(true);
            }
            Ok((
                vec![
                    cook("eng", None, Some(SPEND), Some(me())),
                    cook("qa", None, Some(SPEND), Some(me())),
                ],
                vec![
                    acct("claude-default", "Main", Some(100.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn apply(&self, m: &Move) -> Result<Option<String>> {
            self.applied.borrow_mut().push(m.clone());
            Ok(None)
        }
        fn log(&self, m: &Move, how: &str) -> Result<()> {
            self.logged
                .borrow_mut()
                .push(format!("{how} {} {}->{}", m.cook, m.from_label, m.to_label));
            Ok(())
        }
    }

    fn fake(stopped: bool, stop_after_read: bool) -> Fake {
        Fake {
            held: BTreeSet::new(),
            stop_after_read,
            stop: Cell::new(stopped),
            applied: RefCell::default(),
            logged: RefCell::default(),
        }
    }

    #[test]
    fn moves_one_agent_at_a_time_and_logs_it() {
        let f = fake(false, false);
        let out = move_next(&f, NOW, "auto").unwrap();
        assert!(matches!(out, Outcome::Moved { .. }));
        assert_eq!(f.applied.borrow().len(), 1);
        assert_eq!(*f.logged.borrow(), ["auto eng Main->Work"]);
    }

    #[test]
    fn moves_a_running_agent_once_its_account_reaches_the_switch_threshold() {
        let accts = [
            acct("claude-default", "Main", Some(92.0)),
            acct("w", "Work", Some(40.0)),
        ];
        let eng = [cook("eng", None, None, Some(me()))];
        let m = pick_at(&eng, &accts, Some(&me()), NOW, Some(90.0)).unwrap();
        assert_eq!(
            (m.cook.as_str(), m.to.as_str(), m.at_percent),
            ("eng", "w", Some(92))
        );
        // Off, below the threshold, or paused for another reason: it stays.
        assert_eq!(pick_at(&eng, &accts, Some(&me()), NOW, None), None);
        assert_eq!(pick_at(&eng, &accts, Some(&me()), NOW, Some(95.0)), None);
        let other = [cook("eng", None, Some("exceed context limit"), Some(me()))];
        assert_eq!(pick_at(&other, &accts, Some(&me()), NOW, Some(90.0)), None);
        // Never someone else's running agent.
        let theirs = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        let sams = [cook("eng", None, None, Some(theirs))];
        assert_eq!(pick_at(&sams, &accts, Some(&me()), NOW, Some(90.0)), None);
    }

    #[test]
    fn a_working_agent_waits_at_the_threshold_unless_it_can_move_in_place() {
        let agent = |state: &str, active: Option<&str>, queued| crate::bridge::AgentState {
            state: state.into(),
            active: active.map(str::to_string),
            queued,
            ..Default::default()
        };
        assert!(free_to_move(&agent("idle", None, Some(0)), || false));
        for working in [
            agent("busy", Some("t1"), Some(0)),
            agent("busy", None, Some(0)),
            agent("idle", Some("t1"), Some(0)),
            agent("idle", None, Some(2)),
            // An older kitchen that doesn't say how many wait.
            agent("idle", None, None),
        ] {
            assert!(!free_to_move(&working, || false), "{working:?}");
            assert!(free_to_move(&working, || true), "{working:?}");
        }
        let accts = [
            acct("claude-default", "Main", Some(92.0)),
            acct("w", "Work", Some(40.0)),
        ];
        let busy = Cook {
            free: false,
            ..cook("busy", None, None, Some(me()))
        };
        let pick = |cooks: &[Cook]| pick_at(cooks, &accts, Some(&me()), NOW, Some(90.0));
        assert_eq!(pick(std::slice::from_ref(&busy)), None);
        let idle = cook("idle", None, None, Some(me()));
        assert_eq!(pick(&[busy.clone(), idle]).unwrap().cook, "idle");
        // Paused on the limit, its work has already stopped: it moves as before.
        let paused = Cook {
            paused: Some(SPEND.into()),
            ..busy
        };
        assert_eq!(pick(&[paused]).unwrap().at_percent, None);
    }

    #[test]
    fn a_full_monthly_cap_counts_toward_the_switch_threshold() {
        let mut main = acct("claude-default", "Main", Some(10.0));
        main.spend = Some(crate::spend::Spend {
            used_percent: Some(91.0),
            as_of: NOW,
        });
        let accts = [main, acct("w", "Work", Some(40.0))];
        let m = pick_at(
            &[cook("eng", None, None, Some(me()))],
            &accts,
            Some(&me()),
            NOW,
            Some(90.0),
        )
        .unwrap();
        assert_eq!(m.at_percent, Some(91));
    }

    #[test]
    fn a_paused_agent_moves_before_a_running_one_and_the_fullest_running_one_first() {
        let accts = [
            acct("claude-default", "Main", Some(95.0)),
            acct("a", "Alt", Some(91.0)),
            acct("w", "Work", Some(10.0)),
        ];
        let calm = cook("calm", Some("a"), None, Some(me()));
        let busy = cook("busy", None, None, Some(me()));
        let stuck = cook("stuck", Some("a"), Some(SPEND), Some(me()));
        let first = |cooks: &[Cook]| pick_at(cooks, &accts, Some(&me()), NOW, Some(90.0)).unwrap();
        assert_eq!(first(&[calm.clone(), busy.clone(), stuck]).cook, "stuck");
        assert_eq!(first(&[calm, busy]).cook, "busy");
    }

    #[test]
    fn a_low_switch_threshold_also_lowers_the_room_a_new_account_needs() {
        // At 70%, Work (75%) would itself be over the threshold: moving there would move it again.
        let accts = [
            acct("claude-default", "Main", Some(78.0)),
            acct("w", "Work", Some(75.0)),
        ];
        let eng = [cook("eng", None, None, Some(me()))];
        assert_eq!(pick_at(&eng, &accts, Some(&me()), NOW, Some(70.0)), None);
        let roomy = [accts[0].clone(), acct("w", "Work", Some(65.0))];
        assert_eq!(
            pick_at(&eng, &roomy, Some(&me()), NOW, Some(70.0)).map(|m| m.to),
            Some("w".to_string())
        );
    }

    /// A Mover whose only agent is running on a 95% account.
    struct Running {
        switch_at: Option<f64>,
        got_work: bool,
        applied: RefCell<Vec<Move>>,
    }

    impl Mover for Running {
        fn stopped(&self) -> bool {
            false
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            Ok((
                vec![cook("eng", None, None, Some(me()))],
                vec![
                    acct("claude-default", "Main", Some(95.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn switch_at(&self) -> Option<f64> {
            self.switch_at
        }
        fn got_work(&self, _: &Move) -> Result<bool> {
            Ok(self.got_work)
        }
        fn apply(&self, m: &Move) -> Result<Option<String>> {
            self.applied.borrow_mut().push(m.clone());
            Ok(None)
        }
        fn log(&self, _: &Move, _: &str) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn only_the_watcher_moves_running_agents_and_only_while_the_threshold_is_on() {
        let on = Running {
            switch_at: Some(90.0),
            got_work: false,
            applied: RefCell::default(),
        };
        assert!(matches!(
            move_next(&on, NOW, "button").unwrap(),
            Outcome::Nothing
        ));
        assert!(matches!(
            move_next(&on, NOW, "auto").unwrap(),
            Outcome::Moved { .. }
        ));
        assert_eq!(on.applied.borrow()[0].at_percent, Some(95));
        // It got a ticket since it was read: it stays, and the next check looks again.
        let busy = Running {
            switch_at: Some(90.0),
            got_work: true,
            applied: RefCell::default(),
        };
        assert!(matches!(
            move_next(&busy, NOW, "auto").unwrap(),
            Outcome::Nothing
        ));
        assert!(busy.applied.borrow().is_empty());
        let off = Running {
            switch_at: None,
            got_work: false,
            applied: RefCell::default(),
        };
        assert!(matches!(
            move_next(&off, NOW, "auto").unwrap(),
            Outcome::Nothing
        ));
    }

    #[test]
    fn a_running_agents_move_says_how_full_its_account_was_not_that_it_paused() {
        let m = Move {
            at_percent: Some(91),
            active: Some("t1".into()),
            ..eng_to_work()
        };
        assert!(
            handoff_text(&m).contains("which had used 91% of the usage limit of account \"Main\"")
        );
        assert!(!handoff_text(&m).contains("paused"));
        assert!(handoff_text(&eng_to_work()).contains("which paused on the usage limit"));
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log_move(&store, &m, "failed", NOW).unwrap();
        let log = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        assert!(log.contains("\"outcome\":\"eng stays on Main\""), "{log}");
        // The banner reads the latest move back from the log, so the percent must survive it.
        log_move(&store, &m, "auto", NOW + 1).unwrap();
        assert_eq!(
            last_move(&store).unwrap().unwrap().moved.at_percent,
            Some(91)
        );
    }

    #[test]
    fn stop_halts_it_before_reading_and_before_acting() {
        let f = fake(true, false);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Stopped);
        let f = fake(false, true);
        assert_eq!(move_next(&f, NOW, "button").unwrap(), Outcome::Stopped);
        assert!(f.applied.borrow().is_empty());
        assert!(f.logged.borrow().is_empty());
    }

    #[test]
    fn the_watcher_leaves_an_agent_someone_moved_back_but_the_button_still_moves_it() {
        let mut f = fake(false, false);
        f.held = [
            ("p".to_string(), "eng".to_string()),
            ("p".to_string(), "qa".to_string()),
        ]
        .into();
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(matches!(
            move_next(&f, NOW, "button").unwrap(),
            Outcome::Moved { .. }
        ));
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        log_move(&store, &m, "auto", NOW).unwrap();
        assert!(held_agents(&store).unwrap().is_empty());
        let back = Move {
            from: m.to.clone(),
            to: m.from.clone(),
            ..m.clone()
        };
        log_move(&store, &back, "undo", NOW + 1).unwrap();
        assert_eq!(
            held_agents(&store).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        log_move(&store, &m, "button", NOW + 2).unwrap();
        assert!(held_agents(&store).unwrap().is_empty());
    }

    #[test]
    fn the_button_moves_agents_one_after_another_and_stops_when_nothing_is_left() {
        let f = fake(false, false);
        // The fake keeps reporting both agents paused on Main; each pass moves the first one.
        let done = move_all(&f, NOW, 2).unwrap();
        assert_eq!(done.len(), 2);
        assert_eq!(
            *f.logged.borrow(),
            ["button eng Main->Work", "button eng Main->Work"]
        );
        let f = fake(true, false);
        assert!(move_all(&f, NOW, 5).unwrap().is_empty());
    }

    /// A mover whose only agent already sits on Work, as a move left it.
    struct Moved {
        owner: Option<Who>,
        stop: Cell<bool>,
        applied: RefCell<Vec<Move>>,
        logged: RefCell<Vec<String>>,
    }

    impl Mover for Moved {
        fn stopped(&self) -> bool {
            self.stop.get()
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            Ok((
                vec![cook("eng", Some("w"), None, self.owner.clone())],
                vec![
                    acct("claude-default", "Main", Some(100.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn apply(&self, m: &Move) -> Result<Option<String>> {
            self.applied.borrow_mut().push(m.clone());
            Ok(None)
        }
        fn log(&self, m: &Move, how: &str) -> Result<()> {
            self.logged
                .borrow_mut()
                .push(format!("{how} {} {}->{}", m.cook, m.from_label, m.to_label));
            Ok(())
        }
    }

    fn moved(owner: Option<Who>, stopped: bool) -> Moved {
        Moved {
            owner,
            stop: Cell::new(stopped),
            applied: RefCell::default(),
            logged: RefCell::default(),
        }
    }

    fn eng_to_work() -> Move {
        Move {
            project: "p".into(),
            cook: "eng".into(),
            from: "claude-default".into(),
            from_label: "Main".into(),
            to: "w".into(),
            to_label: "Work".into(),
            active: None,
            renamed: None,
            at_percent: None,
        }
    }

    #[test]
    fn move_back_returns_the_agent_to_its_old_account_even_when_that_one_is_full() {
        let f = moved(Some(me()), false);
        let out = move_back(&f, &eng_to_work()).unwrap();
        let Outcome::Moved { moved } = out else {
            panic!("not moved: {out:?}")
        };
        assert_eq!(
            (moved.from.as_str(), moved.to.as_str()),
            ("w", "claude-default")
        );
        assert_eq!(*f.logged.borrow(), ["undo eng Work->Main"]);
    }

    #[test]
    fn move_back_is_refused_for_someone_elses_agent_an_agent_no_longer_there_and_while_stopped() {
        let guest = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        assert!(move_back(&moved(Some(guest), false), &eng_to_work()).is_err());
        let mut gone = eng_to_work();
        gone.cook = "qa".into();
        assert!(move_back(&moved(Some(me()), false), &gone).is_err());
        let f = moved(Some(me()), true);
        assert_eq!(move_back(&f, &eng_to_work()).unwrap(), Outcome::Stopped);
        assert!(f.applied.borrow().is_empty());
    }

    #[test]
    fn the_last_move_is_offered_until_it_is_moved_back() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert_eq!(last_move(&store).unwrap(), None);
        let m = eng_to_work();
        log_move(&store, &m, "auto", NOW).unwrap();
        assert_eq!(
            last_move(&store).unwrap(),
            Some(LastMove {
                at: NOW,
                moved: m.clone()
            })
        );
        let back = Move {
            from: m.to.clone(),
            from_label: m.to_label.clone(),
            to: m.from.clone(),
            to_label: m.from_label.clone(),
            ..m
        };
        log_move(&store, &back, "undo", NOW + 5).unwrap();
        assert_eq!(last_move(&store).unwrap(), None);
    }

    #[test]
    fn a_rehired_agent_starts_in_its_own_folder_else_the_projects() {
        let full = r#"{"agents":[{"agent":{"name":"eng","cwd":"/work/app-wt"}},{"agent":{"name":"qa","cwd":null}}]}"#;
        let folder = |cook: &str, full: &str| rehire_profile(full, cook, "/work/app").0;
        assert_eq!(folder("eng", full), "/work/app-wt");
        assert_eq!(folder("qa", full), "/work/app");
        assert_eq!(folder("gone", full), "/work/app");
        assert_eq!(folder("eng", ""), "/work/app");
    }

    #[test]
    fn a_rehired_agent_keeps_its_kitchen_role_model_and_effort() {
        let full = r#"{"agents":[
            {"agent":{"name":"eng","role":"eng","model":"opus","effort":"high"}},
            {"agent":{"name":"own","role":"yoke-app-own-0011223344556677","model":null,"effort":null}},
            {"agent":{"name":"plain","role":"_default","model":"","effort":"low"}}]}"#;
        let profile = |cook: &str| rehire_profile(full, cook, "/work/app").1;
        let want = |role: Option<&str>, model: Option<&str>, effort: Option<&str>| {
            crate::agents::Profile {
                role: role.map(Into::into),
                model: model.map(Into::into),
                effort: effort.map(Into::into),
                instructions: None,
            }
        };
        assert_eq!(
            profile("eng"),
            want(Some("eng"), Some("opus"), Some("high"))
        );
        // Yoke's per-agent role and kitchen's default aren't roles to hire with.
        assert_eq!(profile("own"), want(None, None, None));
        assert_eq!(profile("plain"), want(None, None, Some("low")));
        assert_eq!(profile("gone"), want(None, None, None));
    }

    #[test]
    fn kitchen_move_names_a_saved_account_first_and_sends_none_for_this_macs_login() {
        let run = |to: Option<&str>| {
            let log = RefCell::new(Vec::<String>::new());
            kitchen_move(
                to,
                "eng",
                |id| {
                    log.borrow_mut().push(format!("register {id}"));
                    Ok(())
                },
                |args| {
                    log.borrow_mut().push(args.join(" "));
                    Ok(())
                },
            )
            .unwrap();
            log.into_inner()
        };
        assert_eq!(run(None), ["move -- eng"]);
        assert_eq!(
            run(Some("01jwork")),
            ["register 01jwork", "move --account 01jwork -- eng"]
        );
        // An account kitchen can't be told about isn't moved onto.
        let called = Cell::new(false);
        let r = kitchen_move(
            Some("01jwork"),
            "eng",
            |_| Err(failed("no launcher")),
            |_| {
                called.set(true);
                Ok(())
            },
        );
        assert!(r.is_err() && !called.get());
    }

    /// Records the fallback's steps in order; `hire` answers with `hire_says`.
    struct FakeHands {
        names: Vec<String>,
        hire_says: std::result::Result<Option<String>, String>,
        steps: RefCell<Vec<String>>,
    }

    impl Hands for FakeHands {
        fn names(&self) -> Result<Vec<String>> {
            Ok(self.names.clone())
        }
        fn hire(&self, name: &str) -> Result<Option<String>> {
            self.steps.borrow_mut().push(format!("hire {name}"));
            self.hire_says.clone().map_err(BridgeError::Failed)
        }
        fn retire(&self, name: &str, working_too: bool) -> Result<()> {
            let only = if working_too { "" } else { " if free" };
            self.steps.borrow_mut().push(format!("retire {name}{only}"));
            Ok(())
        }
        fn hand_off(&self, name: &str, _text: &str) -> Result<()> {
            self.steps.borrow_mut().push(format!("ticket {name}"));
            Ok(())
        }
    }

    fn hands(hire_says: std::result::Result<Option<String>, String>) -> FakeHands {
        FakeHands {
            names: vec!["eng".into(), "qa".into()],
            hire_says,
            steps: RefCell::default(),
        }
    }

    #[test]
    fn the_replacement_is_hired_and_briefed_before_the_old_agent_is_retired() {
        let h = hands(Ok(None));
        assert_eq!(rehire(&h, &eng_to_work()).unwrap(), "eng-moved");
        assert_eq!(
            *h.steps.borrow(),
            ["hire eng-moved", "ticket eng-moved", "retire eng"]
        );
        // One that wasn't paused may have got work meanwhile: then it isn't retired.
        let h = hands(Ok(None));
        let running = Move {
            at_percent: Some(91),
            ..eng_to_work()
        };
        rehire(&h, &running).unwrap();
        assert_eq!(h.steps.borrow()[2], "retire eng if free");
    }

    #[test]
    fn a_failed_hire_leaves_the_old_agent_where_it_is() {
        for says in [
            Ok(Some("Work isn't signed in any more".to_string())),
            Err("kitchen refused".to_string()),
        ] {
            let h = hands(says);
            let e = rehire(&h, &eng_to_work()).unwrap_err().to_string();
            assert!(e.contains("eng stays paused"), "{e}");
            assert_eq!(*h.steps.borrow(), ["hire eng-moved"]);
        }
    }

    #[test]
    fn a_replacement_takes_a_free_name_and_a_move_back_takes_the_old_one_again() {
        let taken = |n: &[&str]| n.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(free_name("eng", &taken(&["eng"])), "eng-moved");
        assert_eq!(
            free_name("eng", &taken(&["eng", "eng-moved"])),
            "eng-moved2"
        );
        assert_eq!(free_name("eng-moved", &taken(&["eng-moved"])), "eng");
        assert_eq!(
            free_name("eng-moved2", &taken(&["eng-moved2", "eng"])),
            "eng-moved"
        );
        let long = "a".repeat(64);
        assert!(free_name(&long, &taken(&[&long])).len() <= 64);
    }

    #[test]
    fn a_failed_move_is_logged_and_the_watcher_leaves_that_agent_alone() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        log_move(&store, &m, "failed", NOW).unwrap();
        assert_eq!(
            held_agents(&store).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        assert_eq!(last_move(&store).unwrap(), None);
        // The banner is told, so it doesn't say Yoke is moving that agent.
        assert_eq!(
            serde_json::to_value(move_state(&store, 85).unwrap()).unwrap(),
            serde_json::json!({"last": null, "held": [{"project": "p", "cook": "eng"}], "switch_at": 85})
        );
        let f = Failing {
            logged: RefCell::default(),
        };
        assert!(move_next(&f, NOW, "auto").is_err());
        assert_eq!(*f.logged.borrow(), ["failed eng"]);
    }

    struct Failing {
        logged: RefCell<Vec<String>>,
    }

    impl Mover for Failing {
        fn stopped(&self) -> bool {
            false
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            Ok((
                vec![cook("eng", None, Some(SPEND), Some(me()))],
                vec![
                    acct("claude-default", "Main", Some(100.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn apply(&self, _m: &Move) -> Result<Option<String>> {
            Err(failed("eng stays paused"))
        }
        fn log(&self, m: &Move, how: &str) -> Result<()> {
            self.logged.borrow_mut().push(format!("{how} {}", m.cook));
            Ok(())
        }
    }

    #[test]
    fn the_log_names_accounts_by_label_and_says_how_to_undo() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = pick(
            &[cook("eng", None, Some(SPEND), Some(me()))],
            &[
                acct("claude-default", "Main", Some(100.0)),
                acct("w", "Work", Some(5.0)),
            ],
            Some(&me()),
            NOW,
        )
        .unwrap();
        log_move(&store, &m, "auto", NOW).unwrap();
        let text = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        let v: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(v["from_label"], "Main");
        assert_eq!(v["to_label"], "Work");
        assert_eq!(v["undo"], "move eng back to Main");
        assert!(handoff_text(&m).contains("Its open ticket was t1"));
    }
}
