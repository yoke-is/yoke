//! Moving agents paused on a usage limit, or still running on an account that
//! reached the host's switch threshold, to another signed-in account of the
//! same person, one agent at a time. The automatic watcher and the banner's
//! "Move paused agents" button both run [`move_next`]; each move is written to
//! `limit-moves.jsonl` with its old and new account labels (never an email or a
//! token), and is undone by moving the agent back the same way.
//!
//! Only Claude agents move: a Codex agent's conversation lives in its own
//! CODEX_HOME, and kitchen doesn't move one to another.

use crate::accounts::{self, AccountView, SignIn};
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result, Sent};
use crate::owners::Who;
use crate::spend::Listed;
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;

mod remote;
pub use remote::{remote_accounts, remote_hosts, Remote};

const LOG: &str = "limit-moves.jsonl";
pub(crate) const TICKET_ROUTES: &str = "limit-move-tickets.json";
/// The agents the person keeps paused on a limit: neither the watcher nor Move paused agents
/// moves them.
const KEPT: &str = "limit-keep-paused.json";
/// Per Mac (`""` is this one), each account an agent was paused on a window's limit of, and when
/// that window resets (Unix seconds) ([`remember_limits`]).
const FULL_UNTIL: &str = "limit-full-until.json";
const HANDOFF_PROBLEM: &str = "Yoke couldn't move the agent: The ticket handover needs attention. ";
/// Opens the `detail` of a failed handover whose old agent is gone for certain.
/// [`held_agents`] reads it back from the log.
const OLD_RETIRED: &str = "The old agent was retired.";
const HANDOFF_PENDING: &str = "handoff_pending";
const LEAD_PENDING: &str = "lead_pending";
const LEAD_BUTTON_PENDING: &str = "lead_button_pending";
const LEAD_UNDO_PENDING: &str = "lead_undo_pending";
static MOVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// A watcher pass that left an agent where it was: the account it would go to has no live sign-in,
/// or the agent, paused on a limit, couldn't move at all ([`Stay`]).
const REFUSED: &str = "refused";
/// The `detail` of a refused line whose account's sign-in couldn't be checked.
const UNCHECKED: &str = "unchecked";
/// The swarm's Concierge was told what a handover left: logged under the agent the handover
/// was from. Neither holds an agent nor lets one go.
const CONCIERGE_TOLD: &str = "concierge_told";
/// What a handover left couldn't reach the Concierge: logged under the agent the handover was
/// to (the old one's, for a handover cut off by a restart), the one line the person sees of it.
const CONCIERGE_UNREACHED: &str = "concierge_unreached";
/// The person's one line when the Concierge couldn't be told: no ticket ids, nothing to resend.
const UNREACHED: &str = "Yoke moved this agent but couldn't confirm that all of its work reached the new agent, and couldn't tell the Concierge to check.";
/// [`UNREACHED`] for a Concierge that has the note but was paused when Yoke sent it (on its own
/// usage limit or spend cap, which the lead waits out since it never moves, or by the person), so
/// it can't check until it resumes. Said as of the send: the line outlives the pause.
const UNREACHED_PAUSED: &str = "Yoke moved this agent but couldn't confirm that all of its work reached the new agent. The Concierge has a note to check, but it was paused when Yoke sent it.";
/// The person's line for a failed handover logged before the Concierge took these over.
const UNCONFIRMED_BEFORE: &str =
    "Yoke couldn't confirm that all of this agent's work reached the new agent.";
/// A replacement took over but Yoke couldn't confirm that the old agent stopped: logged under
/// the old agent after its move, it holds that agent for [`RETRY_AFTER`] so the watcher doesn't
/// hire a second replacement while it may still run.
const OLD_UNCONFIRMED: &str = "old_unconfirmed";
/// How long a handover may sit started before the watcher counts it as cut off (Yoke quit or
/// stopped mid-way) and tells the Concierge.
const STALLED_AFTER: i64 = 10 * 60;
/// How long the watcher leaves an agent whose move couldn't start before trying it again.
const RETRY_AFTER: i64 = 60 * 60;
/// The new agent each move in flight is hiring, by project and the agent it replaces, for
/// [`Live::log_failure`].
static TRIED: std::sync::Mutex<BTreeMap<(String, String), String>> =
    std::sync::Mutex::new(BTreeMap::new());
/// The moves in flight whose old agent wasn't confirmed stopped, by project and agent, for
/// [`Live::log`] to hold once the move is logged ([`log_moved`]).
static HOLD_OLD: std::sync::Mutex<BTreeSet<(String, String)>> =
    std::sync::Mutex::new(BTreeSet::new());
/// When each agent the watcher let wait for its limit ([`RESETS_SOON`]) is due to work again, by
/// the pass that let it wait ([`Mover::watcher`]), project and agent. Forgotten once due, so each
/// wait ends in at most one release.
static WAITED: std::sync::Mutex<BTreeMap<(String, String, String), i64>> =
    std::sync::Mutex::new(BTreeMap::new());

/// An agent's usage on its account must be under this for it to take a moved agent.
const ROOM_BELOW: f64 = 80.0;

/// The watcher leaves an agent paused on a limit that resets within this many seconds where it
/// is: it is working again sooner than a move would settle, and keeps its conversation.
pub const RESETS_SOON: i64 = 15 * 60;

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
    /// Saved account id, or kitchen's name for one Yoke hasn't saved; `None` is this Mac's own
    /// login.
    pub account: Option<String>,
    /// Kitchen's pause reason, when it is paused.
    pub paused: Option<String>,
    /// The ticket it was working on.
    pub active: Option<String>,
    /// Whether the watcher can move it proactively.
    pub running: bool,
    /// Whose agent it is; `None` when Yoke hasn't recorded one.
    pub owner: Option<Who>,
    /// A lead paused on a limit that can't be switched now ([`lead_stays`]): never moved, only
    /// accounted for.
    pub lead_stays: bool,
    /// Never moved by this pass, though its account still counts as paused on a limit: the
    /// person keeps it paused, the watcher doesn't move paused agents, or its limit resets soon
    /// ([`resets_in`]; [`move_next`] tells that one apart, to say why it stays).
    pub kept: bool,
    /// Busy on a turn on this Mac, where a move replaces it: below [`REPLACE_BUSY_AT`] it waits
    /// for the turn to end ([`Live::apply`]), so [`pick_at`] passes it over and the pass goes on
    /// to the next agent. Never set for a lead, or for an agent on another Mac.
    pub busy: bool,
    /// How full its account is, in percent, when Yoke hasn't saved that account and its agents
    /// report it: only to say why the agent stays, since [`pick_at`] never moves it.
    pub unsaved_used: Option<f64>,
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

/// Why a paused agent whose account's monthly spend cap is used up is paused, in its CLI's words.
const SPEND_PAUSE: &str = "rate_limit: You've hit your monthly spend limit";

/// Plain `kitchen status` names no reason for a pause, and [`crate::bridge::parse_status`] reads
/// one only from a used-up plan window. A monthly spend cap isn't a window, so a paused Claude
/// agent whose account's cap is used up is read as paused on that cap: otherwise the watcher
/// would never see it as paused on a limit, and never move it.
fn spend_pauses(st: &mut KitchenStatus, accts: &[Listed]) {
    for a in st.agents.iter_mut() {
        if a.state != "paused"
            || a.paused.is_some()
            || a.backend.as_deref().unwrap_or("claude") != "claude"
        {
            continue;
        }
        let id = a
            .account
            .clone()
            .unwrap_or_else(|| accounts::default_id("claude"));
        let capped = accts.iter().any(|l| {
            l.view.account.id == id
                && l.spend
                    .as_ref()
                    .and_then(|s| s.used_percent)
                    .is_some_and(|used| used >= 100.0)
        });
        if capped {
            a.paused = Some(SPEND_PAUSE.into());
        }
    }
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

/// A fullness as the move log and [`REPLACE_BUSY_AT`] read it: a whole percent, 0 to 100,
/// truncated, so 97.6% isn't counted as the 98% that lets a busy agent be cut off mid-turn.
fn whole_percent(f: f64) -> u8 {
    f.floor().clamp(0.0, 100.0) as u8
}

/// [`pick_at`] without the switch threshold: only agents paused on a limit.
pub fn pick(cooks: &[Cook], accts: &[Listed], me: Option<&Who>, now: i64) -> Option<Move> {
    pick_at(cooks, accts, me, now, None)
}

/// Why an account can't take a moved agent.
enum NoRoom {
    SignedOut,
    /// Its folder signs in as someone other than the person Yoke first saw there.
    OtherLogin,
    /// Agents on it are paused on a limit.
    Paused,
    /// How full it is, in percent.
    Full(f64),
}

/// What keeps `a` from taking an agent, `None` when it has room. `full` is the accounts whose
/// agents are paused on a limit, and `room` the share it must be under.
fn no_room(a: &Listed, full: &BTreeSet<String>, room: f64, now: i64) -> Option<NoRoom> {
    if !a.view.logged_in {
        Some(NoRoom::SignedOut)
    } else if a.view.warning.is_some() {
        Some(NoRoom::OtherLogin)
    } else if full.contains(&a.view.account.id) {
        Some(NoRoom::Paused)
    } else {
        fullness(a, now).filter(|f| *f >= room).map(NoRoom::Full)
    }
}

/// Seconds until the account `c` runs on can take work again, when that is within
/// [`RESETS_SOON`]: it paused on a window's limit, not on its monthly spend cap or credit
/// balance, which no window's reset clears; every window of the account at its limit resets by
/// then; and its spend cap isn't read as full. `None` when it is later, or Yoke can't tell.
fn resets_in(c: &Cook, accts: &[Listed], now: i64) -> Option<i64> {
    let last = window_paused(c, accts)?
        .windows
        .iter()
        .filter(|w| w.resets_at > now && w.used_percent >= 100.0)
        .map(|w| w.resets_at)
        .max()?;
    Some(last - now).filter(|s| *s <= RESETS_SOON)
}

/// The meter of the account `c` paused on, when it paused on a window's limit and the spend cap
/// isn't read as full.
fn window_paused<'a>(c: &Cook, accts: &'a [Listed]) -> Option<&'a crate::accounts::Meter> {
    let reason = c.paused.as_deref().filter(|r| is_limit_pause(r))?;
    if reason.contains("billing_error") || reason.to_ascii_lowercase().contains("spend") {
        return None;
    }
    let a = accts.iter().find(|a| a.view.account.id == account_of(c))?;
    let full = a
        .spend
        .and_then(|s| s.used_percent)
        .is_some_and(|p| p >= 100.0);
    a.view
        .meter
        .as_ref()
        .filter(|m| !full && !m.windows.is_empty())
}

/// Whether the window limit `c` paused on has reset: no window of its account is still full.
fn has_reset(c: &Cook, accts: &[Listed], now: i64) -> bool {
    window_paused(c, accts).is_some_and(|m| {
        !m.windows
            .iter()
            .any(|w| w.used_percent >= 100.0 && w.resets_at > now)
    })
}

fn room_below(switch_at: Option<f64>) -> f64 {
    switch_at.map_or(ROOM_BELOW, |s| s.min(ROOM_BELOW))
}

/// The accounts with an agent paused on a limit.
fn paused_accounts(cooks: &[Cook], accts: &[Listed]) -> BTreeSet<String> {
    let hit = |c: &&Cook| c.paused.as_deref().is_some_and(is_limit_pause);
    let mut full: BTreeSet<String> = cooks.iter().filter(hit).map(account_of).collect();
    // This Mac's own login on a saved account is that account: one limit, never room for the other.
    let twins: Vec<String> = full.iter().filter_map(|id| twin(accts, id)).collect();
    full.extend(twins);
    full
}

/// The other name of account `id`'s login: this Mac's own login and the saved account it is
/// signed in to ([`crate::accounts::AccountView::same_login_as`]).
fn twin(accts: &[Listed], id: &str) -> Option<String> {
    let mac = accts.iter().find(|a| a.view.same_login_as.is_some())?;
    let saved = accts.iter().find(|a| a.view.mac_login)?;
    let (m, s) = (&mac.view.account.id, &saved.view.account.id);
    (id == m)
        .then(|| s.clone())
        .or_else(|| (id == s).then(|| m.clone()))
}

/// Account `id`'s name as Settings → Accounts shows it: this Mac's own login, while it and the
/// saved account it is signed in to both read signed in, goes by that account's label, since
/// Settings shows only that card (`savedTwin` in `src/addAgent.ts`).
fn shown_label(accts: &[Listed], id: &str) -> String {
    let Some(a) = accts.iter().find(|a| a.view.account.id == id) else {
        return id.to_string();
    };
    let signed_in = |v: &AccountView| v.logged_in && v.sign_in != Some(SignIn::Out);
    let saved = accts
        .iter()
        .find(|x| x.view.mac_login && signed_in(&x.view));
    match saved {
        Some(s)
            if a.view.same_login_as.as_ref().is_some_and(|l| !l.is_empty())
                && signed_in(&a.view) =>
        {
            s.view.account.label.clone()
        }
        _ => a.view.account.label.clone(),
    }
}

/// The next agent to move and where, or `None`. A candidate is a Claude agent
/// whose owner is `me` and that is paused on a limit or, with `switch_at` set, still
/// running on an account at least that full (paused ones first, then
/// the fullest account's). It goes to another signed-in Claude account with room (most room
/// first, an unread one counted as empty, and among equals the one with fewest agents, so they
/// spread over every login; a saved account that is the same login as an earlier
/// signed-in one isn't counted again), never one whose monthly spend cap is as full as a
/// window without room, nor one whose agents are paused on a limit too or that refused an agent
/// on a limit not yet reset ([`remember_limits`]), and never a saved folder login whose
/// signed-in email changed from the one Yoke first saw there (someone else's login; this Mac's
/// own login takes a new sign-in as the person's choice). A remembered limit only keeps agents
/// from moving to a login: whether an agent already working there moves goes by what the login
/// reports ([`reported_fullness`]). With `switch_at` set, room also means under that threshold, so a
/// moved agent never lands where it would be moved again. An agent on an account Yoke hasn't
/// saved stays: Yoke can't tell how full that one is, or move the agent back to it.
pub fn pick_at(
    cooks: &[Cook],
    accts: &[Listed],
    me: Option<&Who>,
    now: i64,
    switch_at: Option<f64>,
) -> Option<Move> {
    let me = me?;
    let room = room_below(switch_at);
    let hit: Vec<&Cook> = cooks
        .iter()
        .filter(|c| c.paused.as_deref().is_some_and(is_limit_pause))
        .collect();
    let full = paused_accounts(cooks, accts);
    let fullness_of = |c: &Cook| {
        let id = account_of(c);
        accts
            .iter()
            .find(|a| a.view.account.id == id)
            .and_then(|a| reported_fullness(a, now))
    };
    let mut over: Vec<(&Cook, f64)> = match switch_at {
        Some(at) => cooks
            .iter()
            .filter(|c| c.paused.is_none() && c.running)
            .filter_map(|c| fullness_of(c).filter(|f| *f >= at).map(|f| (c, f)))
            .filter(|(c, f)| !c.busy || whole_percent(*f) >= REPLACE_BUSY_AT)
            .collect(),
        None => Vec::new(),
    };
    over.sort_by(|x, y| y.1.total_cmp(&x.1));
    let mut targets: Vec<(&AccountView, f64)> = accts
        .iter()
        .filter(|a| a.view.account.provider == "claude" && no_room(a, &full, room, now).is_none())
        .filter(|a| !counted_before(accts, &a.view))
        // Only an agent's first reply reads a login, so one never used would otherwise never be.
        .map(|a| (&a.view, used(&a.view, now).unwrap_or(0.0)))
        .collect();
    let agents_on = |id: &str| {
        let other = twin(accts, id);
        cooks
            .iter()
            .filter(|c| {
                let on = account_of(c);
                on == id || Some(&on) == other.as_ref()
            })
            .count()
    };
    targets.sort_by(|x, y| {
        x.1.total_cmp(&y.1)
            .then_with(|| agents_on(&x.0.account.id).cmp(&agents_on(&y.0.account.id)))
    });
    targets.first()?;
    let movable = |c: &Cook| {
        !c.kept
            && c.backend.as_deref().unwrap_or("claude") == "claude"
            && c.owner.as_ref().is_some_and(|o| same_person(o, me))
            && accts.iter().any(|a| a.view.account.id == account_of(c))
    };
    let (cook, at_percent) = match hit.into_iter().find(|c| movable(c)) {
        Some(c) => (c, None),
        None => over
            .into_iter()
            .find(|(c, _)| movable(c))
            .map(|(c, f)| (c, Some(whole_percent(f))))?,
    };
    let from = account_of(cook);
    // Never its own login under the other name: the two can read different spend caps.
    let other = twin(accts, &from);
    let to = targets
        .iter()
        .find(|(v, _)| v.account.id != from && Some(&v.account.id) != other.as_ref())?
        .0;
    let from_label = shown_label(accts, &from);
    Some(Move {
        project: cook.project.clone(),
        cook: cook.name.clone(),
        from,
        from_label,
        to: to.account.id.clone(),
        to_label: shown_label(accts, &to.account.id),
        active: cook.active.clone(),
        renamed: None,
        at_percent,
    })
}

/// Whether `v` is a duplicate of an earlier signed-in account ([`AccountView::duplicate_of`]):
/// one login, which the earlier one already stands for.
fn counted_before(accts: &[Listed], v: &AccountView) -> bool {
    v.duplicate_of.as_ref().is_some_and(|label| {
        accts
            .iter()
            .any(|a| &a.view.account.label == label && a.view.logged_in)
    })
}

/// An agent paused on a usage limit that a watcher pass left where it is.
/// Also one still running on an account past the switch threshold.
#[derive(Debug, Clone, PartialEq)]
pub struct Stay {
    pub project: String,
    pub cook: String,
    pub from: String,
    pub from_label: String,
    pub why: StayWhy,
    /// How full its account is, in percent, when it still runs; `None` when it is paused.
    pub at_percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StayWhy {
    /// Its latest move in the log keeps the watcher off it ([`held_agents`]).
    Held,
    /// The lead, which keeps its account ([`cooks_of`]).
    Lead,
    /// Not a Claude agent.
    Runtime,
    /// Someone else's agent, or one Yoke can't match to the person signed in.
    NotYours,
    /// It runs on an account Yoke hasn't saved.
    Unsaved,
    /// No other account can take it: what is wrong with each.
    NoRoom(Vec<String>),
    /// Its limit resets in this many seconds ([`RESETS_SOON`]).
    ResetsSoon(i64),
    /// It runs on this other Mac, where it keeps its account: moved there in place, its
    /// conversation would stop at a prompt Yoke never answers.
    CantSwitch(String),
}

impl StayWhy {
    /// The reason's name in the log.
    fn key(&self) -> &'static str {
        match self {
            StayWhy::Held => "held",
            StayWhy::Lead => "lead",
            StayWhy::Runtime => "runtime",
            StayWhy::NotYours => "not_yours",
            StayWhy::Unsaved => "unsaved",
            StayWhy::NoRoom(_) => "no_room",
            StayWhy::ResetsSoon(_) => "resets_soon",
            StayWhy::CantSwitch(_) => "cant_switch",
        }
    }

    /// The reason in words. `held_by` is the `how` of the log line that holds the agent, and
    /// `retry_in` the seconds until the watcher tries it again, for a move that didn't start.
    /// Move paused agents is offered only to an agent that isn't `running`: it moves no other.
    fn words(&self, held_by: Option<&str>, retry_in: Option<i64>, running: bool) -> String {
        match self {
            StayWhy::Held if held_by == Some(OLD_UNCONFIRMED) => {
                let minutes = (retry_in.unwrap_or(0) + 59).max(60) / 60;
                format!("Yoke replaced it but couldn't confirm it stopped, so it leaves it for the Concierge to check for {minutes} more minutes")
            }
            StayWhy::Held if retry_in.is_some() => {
                let minutes = (retry_in.unwrap_or(0) + 59).max(60) / 60;
                let when = if minutes == 1 {
                    "a minute".to_string()
                } else {
                    format!("{minutes} minutes")
                };
                let press = if running {
                    ""
                } else {
                    ", or press Move paused agents to move it now"
                };
                format!("its last move didn't start. Yoke tries again on its own in {when}{press}")
            }
            StayWhy::Held => format!(
                "{}{}",
                match held_by {
                    Some("undo") => "you moved it back, so Yoke leaves it there",
                    Some("failed") => "its last move failed",
                    _ => "its last move was never confirmed",
                },
                if running {
                    ""
                } else {
                    ". Press Move paused agents to move it"
                }
            ),
            StayWhy::Lead => "the lead keeps its account until the limit resets".into(),
            StayWhy::Runtime => "Yoke moves only Claude agents".into(),
            StayWhy::NotYours => "Yoke moves only the signed-in person's own agents".into(),
            StayWhy::Unsaved => "it runs on an account Yoke hasn't saved".into(),
            StayWhy::NoRoom(each) if each.is_empty() => {
                "Yoke has no other Claude account saved".into()
            }
            StayWhy::NoRoom(each) => format!("no other account can take it: {}", each.join("; ")),
            StayWhy::CantSwitch(host) => format!(
                "an agent on {host} keeps its account, as its conversation can't follow it to another one{}",
                if running {
                    ""
                } else {
                    ". It waits there for its limit to reset"
                }
            ),
            StayWhy::ResetsSoon(secs) => {
                let minutes = (secs + 59).max(60) / 60;
                let when = if minutes == 1 {
                    "a minute".to_string()
                } else {
                    format!("{minutes} minutes")
                };
                format!("its limit resets in {when}, so Yoke lets it wait. Press Move paused agents to move it now")
            }
        }
    }
}

/// The account `c` runs on, whichever runtime it is.
fn own_account(c: &Cook) -> String {
    c.account
        .clone()
        .unwrap_or_else(|| accounts::default_id(c.backend.as_deref().unwrap_or("claude")))
}

fn stay(c: &Cook, accts: &[Listed], why: StayWhy, at_percent: Option<u8>) -> Stay {
    let from = own_account(c);
    Stay {
        project: c.project.clone(),
        cook: c.name.clone(),
        from_label: shown_label(accts, &from),
        from,
        why,
        at_percent,
    }
}

/// How full the account of a still-running `c` is, when that is `at` percent or more. As in
/// [`pick_at`], a limit [`remember_limits`] added doesn't count.
fn over(c: &Cook, accts: &[Listed], at: f64, now: i64) -> Option<u8> {
    if c.paused.is_some() || !c.running {
        return None;
    }
    let id = own_account(c);
    let used = match accts.iter().find(|a| a.view.account.id == id) {
        Some(a) => reported_fullness(a, now),
        None => c.unsaved_used,
    };
    used.filter(|f| *f >= at).map(whole_percent)
}

/// Whether another account than `from` can take one of its agents, by the rules of [`pick_at`].
fn another_takes(
    accts: &[Listed],
    from: &str,
    full: &BTreeSet<String>,
    room: f64,
    now: i64,
) -> bool {
    let other = twin(accts, from);
    accts.iter().any(|a| {
        let id = a.view.account.id.as_str();
        a.view.account.provider == "claude"
            && id != from
            && other.as_deref() != Some(id)
            && !counted_before(accts, &a.view)
            && no_room(a, full, room, now).is_none()
    })
}

/// Each account of `accts` but `from`, and why it can't take an agent. `checks` is what asking
/// about its sign-in said, for those [`move_next`] then marked as signed out.
fn no_room_words(
    accts: &[Listed],
    from: &str,
    full: &BTreeSet<String>,
    room: f64,
    now: i64,
    checks: &BTreeMap<String, SignIn>,
) -> Vec<String> {
    let other = twin(accts, from);
    accts
        .iter()
        .filter(|a| a.view.account.provider == "claude" && a.view.account.id != from)
        // The same login under its other name is no other account.
        .filter(|a| other.as_deref() != Some(a.view.account.id.as_str()))
        .filter_map(|a| {
            let label = &a.view.account.label;
            let Some(why) = no_room(a, full, room, now) else {
                let same =
                    (a.view.duplicate_of.as_ref()).filter(|_| counted_before(accts, &a.view));
                return same.map(|earlier| format!("{label} is the same login as {earlier}"));
            };
            Some(match why {
                NoRoom::SignedOut => match checks.get(&a.view.account.id) {
                    Some(SignIn::Out) => format!("{label}'s sign-in has expired"),
                    Some(_) => format!("Yoke couldn't check {label}'s sign-in"),
                    None => format!("{label} isn't signed in"),
                },
                NoRoom::OtherLogin => format!("{label} now signs in as someone else"),
                NoRoom::Paused => format!("{label} has agents paused on a limit"),
                NoRoom::Full(p) => {
                    format!("{label} is {p:.0}% used, and Yoke needs it under {room:.0}%")
                }
            })
        })
        .collect()
}

/// A signed-in owner matches by Yoke account; with no sign-in, by this Mac's name.
fn same_person(a: &Who, b: &Who) -> bool {
    match (&a.user_id, &b.user_id) {
        (Some(x), Some(y)) => x == y,
        (None, None) => a.name == b.name,
        _ => false,
    }
}

/// How many separate Claude logins are signed in. One login under several names counts once, by the
/// label of its first card, signed in or not; so do two logins given one label.
fn claude_logins<'a>(views: impl IntoIterator<Item = &'a AccountView>) -> usize {
    let claude = |v: &&AccountView| v.account.provider == "claude";
    let views: Vec<_> = views.into_iter().filter(claude).collect();
    let live = |v: &&&AccountView| v.logged_in && v.sign_in != Some(SignIn::Out);
    // This Mac's own login goes by the saved card marked as the same one, never by finding its
    // label: another login's card can have that label too.
    let saved = views.iter().find(|v| v.mac_login);
    let login = |v: &&'a AccountView| {
        let card = v.same_login_as.as_ref().and(saved).unwrap_or(v);
        card.duplicate_of.as_ref().unwrap_or(&card.account.label)
    };
    let logins: BTreeSet<_> = views.iter().filter(live).map(login).collect();
    logins.len()
}

/// Whether the watcher moves agents paused on a limit: the person's own choice in Settings,
/// else on whenever another Claude login is signed in for them to go to.
pub fn moves_paused_with<'a>(
    choice: Option<bool>,
    views: impl IntoIterator<Item = &'a AccountView>,
) -> bool {
    choice.unwrap_or_else(|| claude_logins(views) >= 2)
}

/// [`moves_paused_with`] for this Mac's saved choice and accounts. Accounts that can't be read
/// count as none, so an unchosen setting reads as off then.
pub fn moves_paused(b: &KitchenBridge) -> bool {
    let choice = b.config().move_paused;
    choice.unwrap_or_else(|| {
        accounts::list(b.store(), &[]).is_ok_and(|views| moves_by_default(b.store(), views))
    })
}

/// Whether `views` turn moving paused agents on with no choice saved, by the last live sign-in
/// answers, which each read of the accounts refreshes: a folder keeps its email once expired.
pub(crate) fn moves_by_default(store: &Store, views: Vec<AccountView>) -> bool {
    accounts::check_sign_ins(store, views, false).is_ok_and(|v| moves_paused_with(None, &v))
}

/// The steps a move takes, so tests can run [`move_next`] without a kitchen.
pub trait Mover {
    /// Whether the global Stop is on.
    fn stopped(&self) -> bool;
    /// Which Mac's agents this pass reads: each tick runs one pass for this Mac and one for each
    /// other Mac, and a pass keeps and forgets only its own waits ([`RESETS_SOON`]).
    fn watcher(&self) -> String {
        String::new()
    }
    /// Agents (project, name) the watcher leaves where they are ([`held_agents`]).
    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        Ok(BTreeSet::new())
    }
    /// Agents (project, name) a move landed in the last [`SETTLE_SECS`] ([`just_moved`]).
    fn just_moved(&self) -> Result<BTreeSet<(String, String)>> {
        Ok(BTreeSet::new())
    }
    /// The planner's inputs, read now.
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)>;
    /// The host's switch threshold in percent; `None` when it is off.
    fn switch_at(&self) -> Option<f64> {
        None
    }
    /// Whether the person chose in Settings that the watcher moves agents paused on a limit;
    /// `None` until they choose ([`moves_paused_with`] settles that).
    fn move_paused(&self) -> Option<bool> {
        Some(true)
    }
    /// Agents (project, name) the person keeps paused on a limit ([`kept_agents`]).
    fn kept(&self) -> Result<BTreeSet<(String, String)>> {
        Ok(BTreeSet::new())
    }
    /// The accounts [`remember_limits`] last recorded as full, and until when.
    fn full_until(&self) -> Result<BTreeMap<String, i64>> {
        Ok(BTreeMap::new())
    }
    /// Record [`Mover::full_until`].
    fn set_full_until(&self, _until: &BTreeMap<String, i64>) -> Result<()> {
        Ok(())
    }
    /// Move one agent through Kitchen, or rehire an ordinary cook when needed.
    fn apply(&self, m: &Move, how: &str) -> Result<Applied>;
    /// Record the move.
    fn log(&self, m: &Move, how: &str) -> Result<()>;
    fn log_failure(&self, m: &Move, _error: &BridgeError) -> Result<()> {
        self.log(m, "failed")
    }
    /// Whether `to`'s sign-in still works; `None` when there is nothing to ask (a token Yoke
    /// filed, or no `claude` on this Mac), which doesn't stop a move.
    fn signed_in(&self, _to: &AccountView) -> Option<SignIn> {
        None
    }
    /// Record that `m` wasn't made because its account's sign-in has expired or couldn't be checked.
    fn log_refused(&self, m: &Move, _why: SignIn) -> Result<()> {
        self.log(m, REFUSED)
    }
    /// Record why the watcher left an agent where it is.
    fn log_stay(&self, _stay: &Stay) -> Result<()> {
        Ok(())
    }
    /// Why `c` can't move however much room another account has: its conversation can't follow
    /// it to another account where it runs. Such an agent stays where it is, and its account still counts as full.
    fn cant_switch(&self, _c: &Cook) -> Option<StayWhy> {
        None
    }
    /// Resume `c` where it is, on its own account, whose limit has reset ([`has_reset`]), and log it.
    fn release(&self, _c: &Cook) -> Result<()> {
        Err(failed("this swarm can't resume an agent"))
    }
}

pub enum Applied {
    Moved(Option<String>),
    LeadPending,
    /// A busy agent waits for its turn to end; the next check tries again.
    Waits,
}

/// What [`move_next`] came to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Outcome {
    Moved {
        moved: Move,
    },
    /// Its limit reset, so it was resumed on its own account instead.
    Released {
        project: String,
        cook: String,
    },
    LeadPending,
    Nothing,
    Stopped,
}

/// Move at most one agent. Stop is checked before reading and again just before
/// acting, so a Stop pressed meanwhile still prevents the move. Only the watcher
/// (`auto`) moves running agents at the switch threshold, and paused ones only when the host
/// turned that on; the Move paused agents button moves paused ones only. An agent the person
/// keeps paused never moves. The watcher also records why each agent paused on a limit, or still
/// running past the threshold, stays where it is, except one that waits only for its turn, that
/// just moved, or that it was told to leave. On its own it lets an agent whose limit resets
/// within [`RESETS_SOON`] wait, and says so.
pub fn move_next(m: &dyn Mover, now: i64, how: &str) -> Result<Outcome> {
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let (mut cooks, mut accts, me) = m.read()?;
    remember_limits(m, &cooks, &mut accts, now);
    let kept = m.kept()?;
    let limited = |c: &Cook| c.paused.as_deref().is_some_and(is_limit_pause);
    let leave_paused = how == "auto"
        && cooks.iter().any(limited)
        && !m.move_paused().unwrap_or_else(|| {
            let works = |v: &AccountView| matches!(m.signed_in(v), None | Some(SignIn::In));
            let checked = accts.iter().map(|a| AccountView {
                logged_in: a.view.logged_in && works(&a.view),
                ..a.view.clone()
            });
            moves_paused_with(None, &checked.collect::<Vec<_>>())
        });
    // The watcher lets an agent whose limit is about to reset wait; a press of Move paused agents
    // moves it anyway.
    let mut soon = BTreeMap::new();
    let mut reset = Vec::new();
    let mine = |c: &Cook| matches!((&c.owner, &me), (Some(o), Some(me)) if same_person(o, me));
    let watcher = m.watcher();
    let mut waited = WAITED.lock().unwrap_or_else(|e| e.into_inner());
    // A wait ends with its pause: an agent that runs again, or a new one under its name, starts over.
    waited.retain(|(w, p, n), _| {
        *w != watcher
            || cooks.iter().any(|c| {
                (&c.project, &c.name) == (p, n) && c.paused.as_deref().is_some_and(is_limit_pause)
            })
    });
    for c in &mut cooks {
        let limit_paused = c.paused.as_deref().is_some_and(is_limit_pause);
        let key = (watcher.clone(), c.project.clone(), c.name.clone());
        let due = how == "auto" && waited.get(&key).is_some_and(|at| *at <= now);
        if kept.contains(&(c.project.clone(), c.name.clone())) || (leave_paused && limit_paused) {
            c.kept = true;
        } else if due && !c.lead_stays && mine(c) && has_reset(c, &accts, now) {
            // Its own account has room again: resumed there, it keeps its conversation. Its wait
            // is forgotten when that is tried.
            c.kept = true;
            reset.push(c.clone());
        } else if due {
            waited.remove(&key);
        } else if let Some(secs) = resets_in(c, &accts, now).filter(|_| how == "auto") {
            waited.insert(key.clone(), now + secs);
            soon.insert((key.1, key.2), secs);
            c.kept = true;
        }
    }
    drop(waited);
    let paused: Vec<Cook> = cooks
        .iter()
        .filter(|c| how == "auto" && c.paused.as_deref().is_some_and(is_limit_pause))
        .cloned()
        .collect();
    let switch_at = if how == "auto" { m.switch_at() } else { None };
    let mut running: Vec<(Cook, u8)> = switch_at.map_or_else(Vec::new, |at| {
        cooks
            .iter()
            .filter_map(|c| over(c, &accts, at, now).map(|p| (c.clone(), p)))
            .collect()
    });
    // After these are taken: their copies keep why each was kept, so one held only by its runtime
    // still says so below.
    for c in &mut cooks {
        if m.cant_switch(c).is_some() {
            c.kept = true;
        }
    }
    cooks.retain(|c| !c.lead_stays);
    let mut held = BTreeSet::new();
    // A person's Move back stands: only their own press of the button moves that agent again.
    if how == "auto" {
        held = m.held()?;
        cooks.retain(|c| !held.contains(&(c.project.clone(), c.name.clone())));
        // An agent just moved reads as full for a while (its usage can still be its old
        // account's): it moves again only once it is paused on a limit.
        let settling = m.just_moved()?;
        cooks.retain(|c| {
            c.paused.as_deref().is_some_and(is_limit_pause)
                || !settling.contains(&(c.project.clone(), c.name.clone()))
        });
        running.retain(|(c, _)| !settling.contains(&(c.project.clone(), c.name.clone())));
    }
    // One not resumed here (signed out, or the release failed) is moved by the next pass. One the
    // person moved back is resumed too: a release keeps it on the account they chose.
    for c in &reset {
        if m.stopped() {
            return Ok(Outcome::Stopped);
        }
        let key = (watcher.clone(), c.project.clone(), c.name.clone());
        WAITED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        let own = accts.iter().find(|a| a.view.account.id == account_of(c));
        if own.is_some_and(|a| !matches!(m.signed_in(&a.view), None | Some(SignIn::In))) {
            continue;
        }
        match m.release(c) {
            Ok(()) => {
                return Ok(Outcome::Released {
                    project: c.project.clone(),
                    cook: c.name.clone(),
                })
            }
            Err(e) => eprintln!("yoke: couldn't resume {} on its own account: {e}", c.name),
        }
    }
    // An account whose sign-in has expired takes no agent: one started there stops at once
    // with 'Login expired'. Nor does one whose check failed (a loaded Mac can time it out).
    // Say so and try the next account.
    let mut checks = BTreeMap::new();
    let mv = loop {
        let Some(mv) = pick_at(&cooks, &accts, me.as_ref(), now, switch_at) else {
            break None;
        };
        let Some(to) = accts.iter_mut().find(|a| a.view.account.id == mv.to) else {
            break Some(mv);
        };
        let why = match m.signed_in(&to.view) {
            None | Some(SignIn::In) => break Some(mv),
            Some(why) => why,
        };
        checks.insert(mv.to.clone(), why);
        to.view.logged_in = false;
        // Best effort: a log that can't be written shouldn't keep the next account from taking it.
        if let Err(e) = m.log_refused(&mv, why) {
            eprintln!("yoke: couldn't log a refused move of {}: {e}", mv.cook);
        }
    };
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let full = paused_accounts(&cooks, &accts);
    let room = room_below(switch_at);
    let left = (paused.iter().map(|c| (c, None))).chain(running.iter().map(|(c, p)| (c, Some(*p))));
    for (c, at_percent) in left {
        let saved = accts.iter().any(|a| a.view.account.id == account_of(c));
        let mine = mine(c);
        let waits = soon.get(&(c.project.clone(), c.name.clone()));
        let why = if c.kept && waits.is_none() {
            continue;
        } else if c.backend.as_deref().unwrap_or("claude") != "claude" {
            StayWhy::Runtime
        } else if !mine {
            StayWhy::NotYours
        } else if !saved {
            StayWhy::Unsaved
        } else if held.contains(&(c.project.clone(), c.name.clone())) {
            StayWhy::Held
        } else if c.lead_stays {
            StayWhy::Lead
        } else if let Some(secs) = waits {
            StayWhy::ResetsSoon(*secs)
        } else if let Some(why) = m.cant_switch(c) {
            why
        } else if match at_percent {
            None => mv.is_none(),
            // A busy one that an account can take only waits for its turn to end.
            Some(_) => !another_takes(&accts, &account_of(c), &full, room, now),
        } {
            let from = account_of(c);
            StayWhy::NoRoom(no_room_words(&accts, &from, &full, room, now, &checks))
        } else {
            continue;
        };
        if let Err(e) = m.log_stay(&stay(c, &accts, why, at_percent)) {
            eprintln!("yoke: couldn't log why {} stays: {e}", c.name);
        }
    }
    match mv {
        Some(mv) => attempt(m, mv, how),
        None => Ok(Outcome::Nothing),
    }
}

/// Keep each account an agent is paused on a window's limit of full until that window resets,
/// after the agent has moved off it too: only agents on a login read it, and an unread one counts
/// as empty, so without this the next pass would send agents straight back. It holds whichever
/// account the login's folder names by then: a folder can name a new account while the login
/// still runs on the old one, whose limit refuses the agents. Each account's meter in `accts`
/// (and its other name's, [`twin`]) gets the remembered window. A pause whose window Yoke didn't
/// read (a spend cap or credit balance) isn't remembered: those are read per account anyway.
/// A record that can't be read or written costs only what it remembers, never the pass.
fn remember_limits(m: &dyn Mover, cooks: &[Cook], accts: &mut [Listed], now: i64) {
    let before = m.full_until().unwrap_or_else(|e| {
        eprintln!("yoke: couldn't read which logins are full: {e}");
        BTreeMap::new()
    });
    let mut until: BTreeMap<String, i64> = before
        .iter()
        .filter(|(_, end)| **end > now)
        .map(|(id, end)| (id.clone(), *end))
        .collect();
    for c in cooks {
        let Some(end) = window_paused(c, accts).and_then(|m| {
            m.windows
                .iter()
                .filter(|w| w.used_percent >= 100.0 && w.resets_at > now)
                .map(|w| w.resets_at)
                .max()
        }) else {
            continue;
        };
        let at = until.entry(account_of(c)).or_insert(end);
        *at = (*at).max(end);
    }
    if until != before {
        if let Err(e) = m.set_full_until(&until) {
            eprintln!("yoke: couldn't record which logins are full: {e}");
        }
    }
    let twins: Vec<(String, i64)> = until
        .iter()
        .filter_map(|(id, end)| Some((twin(accts, id)?, *end)))
        .collect();
    for (id, end) in until.into_iter().chain(twins) {
        let Some(a) = accts.iter_mut().find(|a| a.view.account.id == id) else {
            continue;
        };
        let meter = a.view.meter.get_or_insert_with(|| crate::accounts::Meter {
            windows: Vec::new(),
            plan: None,
            as_of: now,
            source: "kitchen",
        });
        if !meter
            .windows
            .iter()
            .any(|w| w.used_percent >= 100.0 && w.resets_at >= end)
        {
            meter.windows.push(crate::accounts::Window {
                name: REMEMBERED.into(),
                used_percent: 100.0,
                resets_at: end,
            });
        }
    }
}

/// The name of a window [`remember_limits`] adds to a login's meter.
const REMEMBERED: &str = "remembered limit";

/// [`fullness`] by what the login itself reported, without a limit [`remember_limits`] added.
fn reported_fullness(a: &Listed, now: i64) -> Option<f64> {
    let mut a = a.clone();
    if let Some(m) = a.view.meter.as_mut() {
        m.windows.retain(|w| w.name != REMEMBERED);
    }
    fullness(&a, now)
}

/// [`Mover::full_until`] of the Mac `host` names (`""` for this one).
fn full_until(store: &Store, host: &str) -> Result<BTreeMap<String, i64>> {
    let all: BTreeMap<String, BTreeMap<String, i64>> =
        read_json(&store.dir().join(FULL_UNTIL))?.unwrap_or_default();
    Ok(all.get(host).cloned().unwrap_or_default())
}

/// [`Mover::set_full_until`] of the Mac `host` names (`""` for this one). A file that can't be
/// read is written over, so a damaged one heals at the next write.
fn set_full_until(store: &Store, host: &str, until: &BTreeMap<String, i64>) -> Result<()> {
    let _g = store.lock();
    let path = store.dir().join(FULL_UNTIL);
    let mut all: BTreeMap<String, BTreeMap<String, i64>> =
        read_json(&path).ok().flatten().unwrap_or_default();
    if until.is_empty() {
        all.remove(host);
    } else {
        all.insert(host.to_string(), until.clone());
    }
    write_json(&path, &all)?;
    Ok(())
}

/// Apply `mv`; a failure is logged, so the watcher leaves that agent alone for a while
/// ([`held_agents`]).
fn attempt(m: &dyn Mover, mut mv: Move, how: &str) -> Result<Outcome> {
    match m.apply(&mv, how) {
        Ok(Applied::Moved(renamed)) => {
            mv.renamed = renamed;
            m.log(&mv, how)?;
            Ok(Outcome::Moved { moved: mv })
        }
        Ok(Applied::LeadPending) => Ok(Outcome::LeadPending),
        Ok(Applied::Waits) => Ok(Outcome::Nothing),
        Err(e) => {
            if let Err(le) = m.log_failure(&mv, &e) {
                eprintln!("yoke: couldn't log a failed move of {}: {le}", mv.cook);
            }
            Err(e)
        }
    }
}

/// Append one line to `limit-moves.jsonl`: when, how (`auto` or `button`), the
/// agent, and its old and new account by id and label.
pub fn log_move(store: &Store, m: &Move, how: &str, at: i64) -> Result<()> {
    log_move_detail(store, m, how, at, None)
}

/// [`log_move`], then, when the old agent wasn't confirmed stopped, a line that holds it under
/// its old name ([`OLD_UNCONFIRMED`]): written after the move, which would otherwise let it go.
fn log_moved(store: &Store, m: &Move, how: &str, at: i64, old_runs: bool) -> Result<()> {
    log_move(store, m, how, at)?;
    if old_runs {
        log_move_detail(store, m, OLD_UNCONFIRMED, at, None)?;
    }
    Ok(())
}

fn log_move_detail(
    store: &Store,
    m: &Move,
    how: &str,
    at: i64,
    detail: Option<&str>,
) -> Result<()> {
    log_move_line(store, m, how, at, detail, None)
}

/// [`log_move_detail`]; `retry` marks a failed move the watcher tries again ([`held_agents`]),
/// with the new agent it tried to hire.
fn log_move_line(
    store: &Store,
    m: &Move,
    how: &str,
    at: i64,
    detail: Option<&str>,
    retry: Option<Option<&str>>,
) -> Result<()> {
    let mut line = serde_json::json!({
        "at": at, "how": how, "project": m.project, "cook": m.cook,
        "from": m.from, "from_label": m.from_label, "to": m.to, "to_label": m.to_label,
    });
    if let Some(p) = m.at_percent {
        line["at_percent"] = p.into();
    }
    if matches!(how, LEAD_PENDING | LEAD_BUTTON_PENDING | LEAD_UNDO_PENDING) {
        line["outcome"] = "Lead account change requested".into();
    } else if how == HANDOFF_PENDING {
        line["outcome"] = "The handover started".into();
        if let Some(detail) = detail {
            line["detail"] = detail.into();
        }
        if let Some(Some(name)) = retry {
            line["replacement"] = name.into();
        }
    } else if how == OLD_UNCONFIRMED {
        line["outcome"] = format!(
            "Yoke couldn't confirm that {} stopped after its replacement took over: it leaves it alone for an hour",
            m.cook
        )
        .into();
    } else if how == REFUSED && detail == Some(UNCHECKED) {
        line["outcome"] = format!(
            "{} stayed on {}: Yoke couldn't check {}'s Claude sign-in. It tries again in a minute.",
            m.cook, m.from_label, m.to_label
        )
        .into();
    } else if how == REFUSED {
        line["outcome"] = format!(
            "{} stayed on {}: {}'s Claude sign-in has expired. Sign in to it again in Settings → Accounts.",
            m.cook, m.from_label, m.to_label
        )
        .into();
    } else if how == "failed" {
        line["outcome"] = format!("{}'s move from {} didn't finish", m.cook, m.from_label).into();
        if let Some(detail) = detail {
            line["detail"] = detail.into();
        }
        if let Some(tried) = retry {
            line["retry"] = true.into();
            if let Some(name) = tried {
                line["replacement"] = name.into();
            }
        }
    } else {
        line["undo"] = format!("move {} back to {}", m.name_after(), m.from_label).into();
        if let Some(r) = &m.renamed {
            line["renamed"] = r.clone().into();
        }
    }
    append(store, &line)
}

fn append(store: &Store, line: &serde_json::Value) -> Result<()> {
    let _g = store.lock();
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))?;
    writeln!(f, "{line}")?;
    Ok(())
}

/// Append why an agent stays, at most one line an hour for each agent and reason, counted apart
/// while it runs and once it is paused: `logged` is when each was last written. It names no
/// account to move to, and everything that reads the log for moves skips a refused line.
fn log_stay(
    store: &Store,
    stay: &Stay,
    now: i64,
    logged: &mut BTreeMap<String, i64>,
) -> Result<()> {
    let why = stay.why.key();
    let running = stay.at_percent.is_some();
    let key = format!("{}\t{}\t{why}\t{running}", stay.project, stay.cook);
    if logged.get(&key).is_some_and(|at| now - at < 3600) {
        return Ok(());
    }
    let agent = (stay.project.clone(), stay.cook.clone());
    let held = match stay.why {
        StayWhy::Held => held_lines(store, now)?.remove(&agent),
        _ => None,
    };
    let held_by = held.as_ref().and_then(|v| v["how"].as_str());
    let retry_in = held.as_ref().and_then(retry_at).map(|at| at - now);
    let stayed = match stay.at_percent {
        Some(p) => format!("stayed on {}, which is {p}% used", stay.from_label),
        None => format!("stayed paused on {}", stay.from_label),
    };
    let mut line = serde_json::json!({
        "at": now, "how": REFUSED, "project": stay.project, "cook": stay.cook,
        "from": stay.from, "from_label": stay.from_label, "why": why,
        "outcome": format!("{} {stayed}: {}.", stay.cook, stay.why.words(held_by, retry_in, running)),
    });
    if let Some(p) = stay.at_percent {
        line["at_percent"] = p.into();
    }
    if let Some(v) = &held {
        line["held_since"] = v["at"].clone();
        line["held_by"] = v["how"].clone();
    }
    append(store, &line)?;
    logged.retain(|_, at| now - *at < 3600);
    logged.insert(key, now);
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
    let text = move_log(store)?;
    let Some(line) = text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .find(|v| {
            !matches!(
                v["how"].as_str(),
                Some(
                    "failed"
                        | REFUSED
                        | HANDOFF_PENDING
                        | CONCIERGE_TOLD
                        | CONCIERGE_UNREACHED
                        | OLD_UNCONFIRMED
                        | LEAD_PENDING
                        | LEAD_BUTTON_PENDING
                        | LEAD_UNDO_PENDING
                )
            )
        })
    else {
        return Ok(None);
    };
    if line["how"] == "undo" {
        return Ok(None);
    }
    let last: Option<LastMove> = serde_json::from_value(line).ok();
    Ok(last.filter(|last| {
        last.moved.cook != "sous" || !pending_leads(&text).contains_key(&last.moved.project)
    }))
}

/// How long after a move the agent it landed on stays where it is, unless it pauses on a limit.
pub const SETTLE_SECS: i64 = 30 * 60;

/// The agents (project, name) a move landed in the last [`SETTLE_SECS`] of `log`: under its new
/// name for a replacement.
fn just_moved(log: &str, now: i64) -> Result<BTreeSet<(String, String)>> {
    Ok(log
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| matches!(v["how"].as_str(), Some("auto" | "button")))
        .filter(|v| v["at"].as_i64().is_some_and(|at| now - at < SETTLE_SECS))
        .filter_map(|v| {
            let name = v["renamed"].as_str().or(v["cook"].as_str())?;
            Some((v["project"].as_str()?.to_string(), name.to_string()))
        })
        .collect())
}

fn move_log(store: &Store) -> Result<String> {
    match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.into()),
    }
}

fn pending_leads(text: &str) -> BTreeMap<String, (LastMove, &'static str)> {
    let mut latest = BTreeMap::new();
    for line in text
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|line| line["cook"] == "sous" && line["how"] != REFUSED)
    {
        let Some(project) = line["project"].as_str().map(str::to_owned) else {
            continue;
        };
        let how = match line["how"].as_str() {
            Some(LEAD_PENDING) => "auto",
            Some(LEAD_BUTTON_PENDING) => "button",
            Some(LEAD_UNDO_PENDING) => "undo",
            _ => {
                latest.remove(&project);
                continue;
            }
        };
        if let Ok(moved) = serde_json::from_value(line) {
            latest.insert(project, (moved, how));
        }
    }
    latest
}

fn finish_lead(
    store: &Store,
    request: &LastMove,
    how: &str,
    status: Option<Option<&crate::bridge::LeadCutover>>,
    now: i64,
) -> Result<()> {
    // An unavailable supervisor cannot tell us whether its accepted request completed.
    let Some(status) = status else {
        return Ok(());
    };
    let m = &request.moved;
    if status.is_some_and(|s| s.moving) {
        return Ok(());
    }
    if status.is_some_and(|s| s.account.as_deref() == accounts::saved_id(Some(&m.to))) {
        log_move(store, m, how, now)
    } else if now.saturating_sub(request.at) >= 2 * WATCH_EVERY.as_secs() as i64 {
        // A lost reply doesn't say whether the request was accepted. Observe another
        // watcher tick before retiring a request Kitchen isn't reporting.
        log_move_detail(
            store,
            m,
            "failed",
            now,
            Some(
                "Kitchen couldn't confirm the lead's account change. Check the lead's live screen.",
            ),
        )
    } else {
        Ok(())
    }
}

/// What the banner needs to describe automatic moves and offer an undo.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MoveState {
    pub last: Option<LastMove>,
    pub held: Vec<Held>,
    /// The effective threshold for moving running agents, or 0 when that is off.
    pub switch_at: u8,
    /// Whether the watcher moves agents paused on a limit.
    pub move_paused: bool,
    /// The agents the person keeps paused on a limit.
    pub kept: Vec<KeptAgent>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub failures: Vec<HandoffFailure>,
}

/// An agent of [`kept_agents`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct KeptAgent {
    pub project: String,
    pub cook: String,
}

/// The agents the person keeps paused on a limit, by project and name.
pub fn kept_agents(store: &Store) -> Result<BTreeSet<(String, String)>> {
    let kept: Vec<KeptAgent> = read_json(&store.dir().join(KEPT))?.unwrap_or_default();
    Ok(kept.into_iter().map(|k| (k.project, k.cook)).collect())
}

/// Keep `cook` of `project` paused on a limit, or let it move again: what it is now.
pub fn set_kept(store: &Store, project: &str, cook: &str, keep: bool) -> Result<bool> {
    let _g = store.lock();
    let path = store.dir().join(KEPT);
    let mut kept: BTreeSet<KeptAgent> = read_json::<Vec<KeptAgent>>(&path)?
        .unwrap_or_default()
        .into_iter()
        .collect();
    let agent = KeptAgent {
        project: project.into(),
        cook: cook.into(),
    };
    let changed = if keep {
        kept.insert(agent)
    } else {
        kept.remove(&agent)
    };
    if changed {
        write_json(&path, &kept.into_iter().collect::<Vec<_>>())?;
    }
    Ok(keep)
}

#[derive(Debug, Clone, Deserialize, PartialEq, Serialize)]
pub struct HandoffFailure {
    pub at: i64,
    pub detail: String,
    /// Which agent the failure is about, so the banner can name it as the person knows it.
    pub project: String,
    pub cook: String,
}

/// An agent of [`held_agents`].
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Held {
    pub project: String,
    pub cook: String,
    /// When the watcher tries it again, for an agent whose move couldn't start; none for one
    /// that waits for the person.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
}

pub fn move_state(store: &Store, switch_at: u8, move_paused: bool, now: i64) -> Result<MoveState> {
    Ok(MoveState {
        last: last_move(store)?,
        held: held_until(store, now)?
            .into_iter()
            .map(|((project, cook), retry_at)| Held {
                project,
                cook,
                retry_at,
            })
            .collect(),
        switch_at,
        move_paused,
        kept: kept_agents(store)?
            .into_iter()
            .map(|(project, cook)| KeptAgent { project, cook })
            .collect(),
        failures: handoff_failures(store)?,
    })
}

/// How a handover failure logged before the Concierge took these over began, after
/// [`HANDOFF_PROBLEM`]: each asked the person to check agents and resend tickets by id.
const OLD_HANDOVER_DETAILS: [&str; 3] = [
    OLD_RETIRED,
    "The new agent is ready but Yoke couldn't ",
    "Check the handover to the new agent.",
];
/// The middle of an earlier Yoke's failure for a ticket it queued but couldn't route
/// ("Ticket ID was queued to …").
const OLD_UNROUTED: &str =
    " was queued to the new agent, but Yoke couldn't save its new Chat reference.";

/// A failure's words as the person sees them. A handover's failure logged before the Concierge
/// took these over ([`OLD_HANDOVER_DETAILS`]) is said plainly; any other is shown as it is.
fn plain_detail(detail: &str) -> String {
    let old_handover = OLD_HANDOVER_DETAILS.iter().any(|p| detail.starts_with(p))
        || (detail.starts_with("Ticket ") && detail.contains(OLD_UNROUTED));
    if old_handover {
        UNCONFIRMED_BEFORE.into()
    } else {
        detail.into()
    }
}

/// Append that the Concierge couldn't be told what the handover from `from` to `cook` left.
fn log_unreached(store: &Store, project: &str, cook: &str, from: &str, at: i64) -> Result<()> {
    log_unreached_why(store, project, cook, from, at, UNREACHED)
}

/// [`log_unreached`], saying `detail` to the person.
fn log_unreached_why(
    store: &Store,
    project: &str,
    cook: &str,
    from: &str,
    at: i64,
    detail: &str,
) -> Result<()> {
    append(
        store,
        &serde_json::json!({
            "at": at, "how": CONCIERGE_UNREACHED, "project": project, "cook": cook,
            "replaced": from, "detail": detail,
        }),
    )
}

/// How a ticket to the Concierge went: it reached a Concierge that can act on it, or one that is
/// paused ([`lead_paused`]), which holds it until it resumes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Told {
    Reached,
    Paused,
}

/// Ticket `project`'s Concierge `text` from Yoke ([`Hands::tell_concierge`]).
fn tell_concierge(
    b: &KitchenBridge,
    project: &crate::store::Project,
    text: &str,
    ask: bool,
) -> Result<Told> {
    let st = b.status(project)?;
    let lead = st
        .sous()
        .ok_or_else(|| failed("the swarm has no Concierge"))?;
    send_to_concierge(b, project, &lead.name, lead_paused(lead), text, ask)
}

/// Whether the Concierge is paused, so a ticket waits for it to resume. Any pause counts: plain
/// `kitchen status` names no reason for one on a spend cap ([`spend_pauses`]), and a lead the
/// person keeps paused can't check either.
fn lead_paused(lead: &crate::bridge::AgentState) -> bool {
    lead.state == "paused" || lead.paused.as_deref().is_some_and(is_limit_pause)
}

/// Ticket `lead`, `project`'s Concierge, `text` from Yoke: an ask, or a notice. A ticket to one
/// `paused` ([`lead_paused`]) is still queued, for when it resumes.
fn send_to_concierge(
    b: &KitchenBridge,
    project: &crate::store::Project,
    lead: &str,
    paused: bool,
    text: &str,
    ask: bool,
) -> Result<Told> {
    let sent = if ask {
        b.send_yoke_ask(project, lead, text)
    } else {
        b.send_notice(project, lead, text)
    };
    match sent {
        // It may have been queued: sent again, the Concierge would get it twice.
        Ok(_) | Err(BridgeError::Unconfirmed(_)) if paused => Ok(Told::Paused),
        Ok(_) | Err(BridgeError::Unconfirmed(_)) => Ok(Told::Reached),
        Err(e) => Err(e),
    }
}

/// The handovers that started at least [`STALLED_AFTER`] before `now` and never finished: Yoke
/// quit or stopped part way. Each is its started line; one the Concierge was already told of,
/// or couldn't be, isn't listed again.
fn stalled_handovers(log: &str, now: i64) -> Vec<serde_json::Value> {
    let mut latest: BTreeMap<(String, String), serde_json::Value> = BTreeMap::new();
    for v in log
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["how"] != REFUSED)
    {
        if let (Some(p), Some(c)) = (v["project"].as_str(), v["cook"].as_str()) {
            latest.insert((p.to_string(), c.to_string()), v);
        }
    }
    latest
        .into_values()
        .filter(|v| v["how"] == HANDOFF_PENDING)
        .filter(|v| v["at"].as_i64().is_some_and(|at| now - at >= STALLED_AFTER))
        .collect()
}

/// The Concierge's ticket about a handover cut off part way ([`stalled_handovers`]).
fn stalled_note(line: &serde_json::Value) -> String {
    let old = line["cook"].as_str().unwrap_or("an agent");
    let new = line["replacement"].as_str().unwrap_or("its replacement");
    let ids = line["detail"]
        .as_str()
        .and_then(|d| d.split("Tickets seen before retirement: ").nth(1))
        .map(|ids| format!(" (tickets {})", ids.trim_end_matches('.')))
        .unwrap_or_default();
    format!(
        "Yoke was replacing {old} with {new}, because {old}'s Claude login was at its usage limit, when Yoke stopped part way. It can't tell how much of {old}'s work reached {new}{ids}. Check whether {old} still runs, and what {new} has, against each ticket's PR and the Board; retire {old} if it still runs, then hand {new} what still needs doing. Tell the person only what needs them."
    )
}

/// Why a swarm's Concierge couldn't be told of a cut-off handover.
#[derive(Debug)]
enum NotTold {
    /// It never can be: the project is gone, or its swarm has no Concierge.
    Never(BridgeError),
    /// It may be later: the swarm isn't open yet, or the send failed.
    Yet(BridgeError),
}

/// Tell each swarm's Concierge, once, of a handover Yoke started and never finished, so neither
/// the person nor a stale ticket is left to sort it out. A move under way in this run holds
/// [`MOVE`], and is left to finish.
pub fn tell_of_stalled_handovers(
    b: &KitchenBridge,
    stop: &crate::stop::Stop,
    now: i64,
) -> Result<()> {
    let Ok(_move) = MOVE.try_lock() else {
        return Ok(());
    };
    tell_stalled(b.store(), stop, now, &|project, note| {
        tell_of_stalled(b, project, note)
    })
}

/// Ask `project`'s Concierge, from Yoke, to see to a cut-off handover ([`stalled_note`]).
fn tell_of_stalled(
    b: &KitchenBridge,
    project: &str,
    note: &str,
) -> std::result::Result<Told, NotTold> {
    let p = b.store().get_project(project).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            NotTold::Never(e.into())
        } else {
            NotTold::Yet(e.into())
        }
    })?;
    let st = b.status(&p).map_err(NotTold::Yet)?;
    let lead = st
        .sous()
        .ok_or_else(|| NotTold::Never(failed("the swarm has no Concierge")))?;
    send_to_concierge(b, &p, &lead.name, lead_paused(lead), note, true).map_err(NotTold::Yet)
}

/// [`tell_of_stalled_handovers`], telling through `tell` (project, note). A Concierge told is
/// logged ([`CONCIERGE_TOLD`]) so it is never told twice. One that can't be told yet (the swarm
/// may not be open at launch) is tried again on the next pass, until the handover has stalled
/// for [`STALLED_AFTER`] more; then, or at once when it never can be, the person gets the one
/// line of [`CONCIERGE_UNREACHED`] and it isn't tried again.
/// When telling the Concierge of each cut-off handover first failed in this run, by the log's
/// folder, project and agent: the person hears of it only once it has failed for
/// [`STALLED_AFTER`] since then, however long ago the handover itself started.
static FIRST_UNTOLD: std::sync::Mutex<BTreeMap<(std::path::PathBuf, String, String), i64>> =
    std::sync::Mutex::new(BTreeMap::new());

fn tell_stalled(
    store: &Store,
    stop: &crate::stop::Stop,
    now: i64,
    tell: &dyn Fn(&str, &str) -> std::result::Result<Told, NotTold>,
) -> Result<()> {
    for line in stalled_handovers(&move_log(store)?, now) {
        if stop.is_stopped() {
            return Ok(());
        }
        let (Some(project), Some(cook)) = (line["project"].as_str(), line["cook"].as_str()) else {
            continue;
        };
        let key = (
            store.dir().to_path_buf(),
            project.to_string(),
            cook.to_string(),
        );
        let told = tell(project, &stalled_note(&line));
        let first = {
            let mut untold = FIRST_UNTOLD.lock().unwrap_or_else(|e| e.into_inner());
            if told.is_ok() {
                untold.remove(&key);
                now
            } else {
                *untold.entry(key.clone()).or_insert(now)
            }
        };
        match told {
            Ok(how) => {
                append(
                    store,
                    &serde_json::json!({"at": now, "how": CONCIERGE_TOLD, "project": project, "cook": cook}),
                )?;
                // Told, but paused until it resumes: the person hears it waits.
                if how == Told::Paused {
                    log_unreached_why(store, project, cook, cook, now, UNREACHED_PAUSED)?;
                }
            }
            Err(not) => {
                let (never, e) = match not {
                    NotTold::Never(e) => (true, e),
                    NotTold::Yet(e) => (false, e),
                };
                crate::applog::write(&format!(
                    "Telling the Concierge of {cook}'s cut-off handover failed: {e}"
                ));
                if never || now - first >= STALLED_AFTER {
                    FIRST_UNTOLD
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&key);
                    log_unreached(store, project, cook, cook, now)?;
                }
            }
        }
    }
    Ok(())
}

fn handoff_failures(store: &Store) -> Result<Vec<HandoffFailure>> {
    let text = move_log(store)?;
    let mut latest = BTreeMap::new();
    for line in text
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
    {
        let (Some(project), Some(cook)) = (line["project"].as_str(), line["cook"].as_str()) else {
            continue;
        };
        if line["how"] == REFUSED {
            continue;
        }
        let key = (project.to_string(), cook.to_string());
        if line["how"] == HANDOFF_PENDING || line["how"] == CONCIERGE_TOLD {
            // A handover under way, or one the Concierge took over, is nothing for the person.
            latest.remove(&key);
        } else if line["how"] == "failed" || line["how"] == CONCIERGE_UNREACHED {
            if let Ok(mut failure) = serde_json::from_value::<HandoffFailure>(line) {
                failure.detail = plain_detail(&failure.detail);
                latest.insert(key, failure);
            }
        } else if matches!(
            line["how"].as_str(),
            Some(LEAD_PENDING | LEAD_BUTTON_PENDING | LEAD_UNDO_PENDING)
        ) {
            if let Some(at) = line["at"]
                .as_i64()
                .filter(|at| now_secs().saturating_sub(*at) >= 2 * WATCH_EVERY.as_secs() as i64)
            {
                latest.insert(
                    key.clone(),
                    HandoffFailure {
                        at,
                        detail: "Yoke is still waiting for the lead's account change. Check the lead's live screen.".into(),
                        project: key.0,
                        cook: key.1,
                    },
                );
            } else {
                latest.remove(&key);
            }
        } else {
            latest.remove(&key);
        }
    }
    Ok(latest.into_values().collect())
}

/// Agents the watcher leaves alone at `now`: their latest logged move was a person's move back,
/// or a failed attempt. A person's own press of Move paused agents still moves them.
///
/// A move that failed before any handover holds the agent for [`RETRY_AFTER`] only
/// ([`log_failed`] marks it), so one passing fault doesn't leave it paused until someone looks.
///
/// The log knows an agent only by name, so a name whose agent was replaced and retired isn't
/// held: whoever has it now is another agent.
pub fn held_agents(store: &Store, now: i64) -> Result<BTreeSet<(String, String)>> {
    Ok(held_lines(store, now)?.into_keys().collect())
}

/// [`held_agents`], each with when the watcher tries it again, if it does.
fn held_until(store: &Store, now: i64) -> Result<BTreeMap<(String, String), Option<i64>>> {
    Ok(held_lines(store, now)?
        .into_iter()
        .map(|(k, v)| (k, retry_at(&v)))
        .collect())
}

/// When the watcher tries again the agent a failed log line holds, for a line marked to retry.
fn retry_at(v: &serde_json::Value) -> Option<i64> {
    v["at"]
        .as_i64()
        .filter(|_| (v["how"] == "failed" && v["retry"] == true) || v["how"] == OLD_UNCONFIRMED)
        .map(|at| at.saturating_add(RETRY_AFTER))
}

/// Whether `cook` is held because a handover to its replacement began and Yoke couldn't confirm
/// how it ended, so the replacement may have its work. A move back or a move that failed before
/// that leaves the agent the only one with it.
fn replaced(store: &Store, project: &str, cook: &str, now: i64) -> Result<bool> {
    let held = held_lines(store, now)?;
    let line = held.get(&(project.to_string(), cook.to_string()));
    Ok(line.is_some_and(|v| v["how"] == OLD_UNCONFIRMED || v["how"] == HANDOFF_PENDING))
}

/// The agents of [`held_agents`], each with the log line that holds it.
fn held_lines(store: &Store, now: i64) -> Result<BTreeMap<(String, String), serde_json::Value>> {
    let text = move_log(store)?;
    let mut latest = std::collections::BTreeMap::new();
    for v in text
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
    {
        // A refusal moved nothing, and a note about the Concierge moved nothing either, so
        // neither holds an agent nor lets one go.
        if matches!(
            v["how"].as_str(),
            Some(REFUSED | CONCIERGE_TOLD | CONCIERGE_UNREACHED)
        ) {
            continue;
        }
        // A failed attempt left the agent under its old name; a move, under its new one.
        let name = match v["how"].as_str() {
            Some(
                "failed" | HANDOFF_PENDING | OLD_UNCONFIRMED | LEAD_PENDING | LEAD_BUTTON_PENDING
                | LEAD_UNDO_PENDING,
            ) => v["cook"].as_str(),
            _ => v["renamed"].as_str().or(v["cook"].as_str()),
        };
        let old_retired = v["how"] == "failed"
            && v["detail"]
                .as_str()
                .is_some_and(|d| d.starts_with(OLD_RETIRED));
        if let (Some(p), Some(c)) = (v["project"].as_str(), name) {
            if let Some(old) = v["cook"].as_str().filter(|old| *old != c) {
                latest.remove(&(p.to_string(), old.to_string()));
            }
            if old_retired {
                latest.remove(&(p.to_string(), c.to_string()));
                continue;
            }
            latest.insert((p.to_string(), c.to_string()), v.clone());
        }
    }
    latest.retain(|_, v| {
        matches!(
            v["how"].as_str(),
            Some(
                "undo"
                    | "failed"
                    | HANDOFF_PENDING
                    | OLD_UNCONFIRMED
                    | LEAD_PENDING
                    | LEAD_BUTTON_PENDING
                    | LEAD_UNDO_PENDING
            )
        ) && retry_at(v).is_none_or(|at| now < at)
    });
    Ok(latest)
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
            !c.lead_stays
                && c.project == last.project
                && c.name == last.name_after()
                && account_of(c) == last.to
        })
        .ok_or_else(|| {
            failed(&format!(
                "the agent isn't on \"{}\" any more",
                last.to_label
            ))
        })?;
    let mine = matches!((&cook.owner, &me), (Some(o), Some(me)) if same_person(o, me));
    if !mine {
        return Err(failed("the agent isn't yours"));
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
    attempt(m, back, "undo")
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
        "You take over from {cook}, which {why} account \"{from}\" and was moved to account \"{to}\". {work} Check the git worktree, beads and open PRs it was using before changing anything. Its tickets may be old: check each against its PR and the Board before acting on it.",
        cook = m.cook,
        from = m.from_label,
        to = m.to_label,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InterruptedTicket {
    id: String,
    short_id: String,
    from: Option<String>,
    text: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct TicketRoute {
    pub ticket: String,
    pub cook: String,
    pub at: u64,
}

type TicketRoutes = BTreeMap<String, BTreeMap<String, TicketRoute>>;

/// Record the replacement only once Kitchen confirms the new ticket's ID.
pub(crate) fn record_ticket_move(
    store: &Store,
    project: &str,
    original: &str,
    route: TicketRoute,
) -> Result<()> {
    let _g = store.lock();
    let path = store.dir().join(TICKET_ROUTES);
    let mut all: TicketRoutes = read_json(&path)?.unwrap_or_default();
    all.entry(project.into())
        .or_default()
        .insert(original.into(), route);
    Ok(write_json(&path, &all)?)
}

/// The tickets that moves have handed to `cook`, including those that reached it by way of others.
pub(crate) fn tickets_moved_to(
    store: &Store,
    project: &str,
    cook: &str,
) -> Result<BTreeSet<String>> {
    let all: TicketRoutes = read_json(&store.dir().join(TICKET_ROUTES))?.unwrap_or_default();
    let Some(routes) = all.get(project) else {
        return Ok(BTreeSet::new());
    };
    let reaches = |original: &String| {
        std::iter::successors(routes.get(original), |r| routes.get(&r.ticket))
            .take(routes.len())
            .any(|r| r.cook == cook)
    };
    Ok(routes.keys().filter(|t| reaches(t)).cloned().collect())
}

/// Find the agent now responsible for a handed-over ticket, including repeated moves.
pub(crate) fn ticket_route(store: &Store, project: &str, original: &str) -> Option<TicketRoute> {
    let all: TicketRoutes = read_json(&store.dir().join(TICKET_ROUTES)).ok()??;
    let routes = all.get(project)?;
    let mut route = routes.get(original)?;
    for _ in 0..routes.len() {
        let Some(next) = routes.get(&route.ticket) else {
            return Some(route.clone());
        };
        route = next;
    }
    None
}

/// The reported ids of `project`'s tickets that moves have handed to a replacement.
fn handed_over(store: &Store, project: &str) -> Result<BTreeSet<String>> {
    let all: TicketRoutes = read_json(&store.dir().join(TICKET_ROUTES))?.unwrap_or_default();
    Ok(all
        .get(project)
        .into_iter()
        .flat_map(|routes| routes.keys().cloned())
        .collect())
}

pub(crate) fn forget_ticket_routes(store: &Store, project: &str) -> Result<()> {
    let _g = store.lock();
    let path = store.dir().join(TICKET_ROUTES);
    let mut all: TicketRoutes = read_json(&path)?.unwrap_or_default();
    if all.remove(project).is_some() {
        write_json(&path, &all)?;
    }
    Ok(())
}

/// Release `name`'s limit pause through `call` (one kitchen command), then send it again each
/// ticket the pause held, which kitchen reports interrupted. `link` records a ticket sent again
/// (its original short ID and what `kitchen ticket` printed); none is sent once `stopped`. The
/// error is a release that failed; `Some` is, in plain words, what wasn't given back.
fn release_in_place(
    call: &dyn Fn(&[&str]) -> Result<String>,
    stopped: &dyn Fn() -> bool,
    link: &dyn Fn(&str, &str) -> Result<()>,
    name: &str,
) -> Result<Option<String>> {
    let tickets = |status: &str, state: &str| -> Result<Vec<InterruptedTicket>> {
        let v: serde_json::Value = serde_json::from_str(status)
            .map_err(|_| failed("the swarm couldn't give Yoke its ticket history"))?;
        let tickets = v["tickets"].as_array().cloned().unwrap_or_default();
        tickets
            .iter()
            .filter(|t| t["cook"] == name && t["status"] == state)
            .map(|t| match (t["id"].as_str(), t["text"].as_str()) {
                (Some(short_id), Some(text)) => Ok(InterruptedTicket {
                    id: t["full_id"].as_str().unwrap_or(short_id).into(),
                    short_id: short_id.into(),
                    from: t["from"].as_str().map(str::to_string),
                    text: text.into(),
                }),
                _ => Err(failed("a ticket couldn't be read")),
            })
            .collect()
    };
    let held = tickets(&call(&["status", "--full"])?, "paused")?;
    call(&["release", "--", name])?;
    let Ok(after) = call(&["status", "--full"]).and_then(|s| tickets(&s, "interrupted")) else {
        return Ok(Some(
            "Yoke couldn't read which message it was on: check its queue and send that message again."
                .into(),
        ));
    };
    let (mut stopped_before, mut failed_sends, mut unlinked) = (0, 0, 0);
    for t in after
        .into_iter()
        .filter(|t| held.iter().any(|h| h.id == t.id))
    {
        let from = t
            .from
            .as_deref()
            .map(|f| format!(" from {f}"))
            .unwrap_or_default();
        let text = format!(
            "Your usage limit reset. Continue interrupted ticket {}{from}. Check what was already done before repeating it.\n\n{}",
            t.id, t.text
        );
        if stopped() {
            stopped_before += 1;
        } else if let Ok(out) = call(&["ticket", "--", name, &text]) {
            unlinked += usize::from(link(&t.short_id, &out).is_err());
        } else {
            failed_sends += 1;
        }
    }
    let messages = |n: usize| match n {
        1 => "the message it was on".to_string(),
        n => format!("{n} messages it was on"),
    };
    let mut problem = Vec::new();
    if stopped_before > 0 {
        problem.push(format!(
            "Stop was on, so Yoke didn't send it {} again: send {} again.",
            messages(stopped_before),
            if stopped_before == 1 { "it" } else { "them" }
        ));
    }
    if failed_sends > 0 {
        problem.push(format!(
            "Yoke couldn't confirm it sent {} again: check its queue before sending {} again.",
            messages(failed_sends),
            if failed_sends == 1 { "it" } else { "them" }
        ));
    }
    if unlinked > 0 {
        problem.push(format!(
            "Yoke sent {} again, but the reply may not show in its Chat thread.",
            messages(unlinked)
        ));
    }
    Ok((!problem.is_empty()).then(|| problem.join(" ")))
}

/// Log that `c` was resumed on its own account. When the release couldn't give it back the
/// message it was on (`problem`), the project's thread says so too, as Yoke's, since the host
/// is the one to send it again. It was released either way: a record that can't be written
/// doesn't undo that.
fn record_release(
    store: &Store,
    threads: Option<&crate::chat::Threads>,
    c: &Cook,
    problem: Option<String>,
) {
    let mut outcome = format!(
        "{}'s limit reset, so Yoke resumed it on the same account.",
        c.name
    );
    if let Some(problem) = &problem {
        outcome = format!("{outcome} {problem}");
    }
    let line = serde_json::json!({
        "at": now_secs(), "how": REFUSED, "project": c.project, "cook": c.name,
        "from": account_of(c), "why": "released", "outcome": outcome,
    });
    if let Err(e) = append(store, &line) {
        eprintln!("yoke: couldn't log resuming {}: {e}", c.name);
    }
    let (Some(threads), Some(_)) = (threads, &problem) else {
        return;
    };
    let said = store
        .get_project(&c.project)
        .map_err(|e| e.to_string())
        .and_then(|p| {
            threads
                .record_notice(&p, None, None, &outcome)
                .map_err(|e| e.to_string())
        });
    if let Err(e) = said {
        eprintln!(
            "yoke: couldn't say in the thread what resuming {} left undone: {e}",
            c.name
        );
    }
}

/// Kitchen keeps ticket text and appends an interruption report even after removing the cook.
/// The tickets are returned in queue order. Completed work and other interruptions stay behind.
/// A ticket a usage limit stopped stays `paused` through the retirement; it is returned when
/// `pending` ([`pending_tickets`]) names it.
fn interrupted_tickets(
    status: &str,
    cook: &str,
    pending: &[String],
) -> Result<Vec<InterruptedTicket>> {
    let v: serde_json::Value = serde_json::from_str(status)
        .map_err(|_| failed("the swarm couldn't give Yoke its ticket history"))?;
    let (Some(tickets), Some(reports)) = (v["tickets"].as_array(), v["reports"].as_array()) else {
        return Err(failed("the swarm couldn't give Yoke its ticket history"));
    };
    let interrupted: BTreeSet<_> = reports
        .iter()
        .filter(|r| {
            r["cook"] == cook && r["outcome"] == "interrupted" && r["text"] == "cook clocked out"
        })
        .filter_map(|r| r["ticket"].as_str())
        .collect();
    // Reports in some versions only carry the shortened ticket ID.
    let mut seen = BTreeSet::new();
    for id in tickets
        .iter()
        .filter(|t| t["cook"] == cook)
        .filter_map(|t| t["id"].as_str())
        .filter(|id| interrupted.contains(id))
    {
        if !seen.insert(id) {
            return Err(failed("two tickets have the same reported ID"));
        }
    }
    let left = |t: &serde_json::Value| match t["status"].as_str() {
        Some("interrupted") => t["id"].as_str().is_some_and(|id| interrupted.contains(id)),
        Some("paused") => t["full_id"]
            .as_str()
            .or_else(|| t["id"].as_str())
            .is_some_and(|id| pending.iter().any(|p| p == id)),
        _ => false,
    };
    tickets
        .iter()
        .filter(|t| t["cook"] == cook && left(t))
        .map(|t| {
            let (Some(short_id), Some(text)) = (t["id"].as_str(), t["text"].as_str()) else {
                return Err(failed("an interrupted ticket couldn't be read"));
            };
            Ok(InterruptedTicket {
                id: t["full_id"].as_str().unwrap_or(short_id).into(),
                short_id: short_id.into(),
                from: t["from"].as_str().map(str::to_string),
                text: text.into(),
            })
        })
        .collect()
}

/// The tickets `cook` has yet to finish, in queue order, with the one a usage limit stopped when
/// the agent is paused on it now. `handed` is the reported ids of tickets already handed over.
fn pending_tickets(status: &str, cook: &str, handed: &BTreeSet<String>) -> Result<Vec<String>> {
    let v: serde_json::Value = serde_json::from_str(status)
        .map_err(|_| failed("the swarm couldn't give Yoke its ticket history"))?;
    let tickets = v["tickets"]
        .as_array()
        .ok_or_else(|| failed("the swarm couldn't give Yoke its ticket history"))?;
    let stopped = limit_stopped(&v, cook, handed);
    let mut seen = BTreeSet::new();
    for id in tickets
        .iter()
        .filter(|t| t["cook"] == cook)
        .filter_map(|t| t["id"].as_str())
        .filter(|id| stopped.contains(id))
    {
        if !seen.insert(id) {
            return Err(failed("two tickets have the same reported ID"));
        }
    }
    tickets
        .iter()
        .filter(|t| {
            t["cook"] == cook
                && match t["status"].as_str() {
                    Some("queued" | "delivering" | "delivered") => true,
                    Some("paused") => t["id"].as_str().is_some_and(|id| stopped.contains(id)),
                    _ => false,
                }
        })
        .map(|t| {
            t["full_id"]
                .as_str()
                .or_else(|| t["id"].as_str())
                .map(str::to_string)
                .ok_or_else(|| failed("a pending ticket couldn't be identified"))
        })
        .collect()
}

/// The reported ids of the tickets behind `cook`'s present limit pause: those of its latest
/// reports, back to the first that isn't a limit pause. An earlier pause it has worked since
/// doesn't count, nor does a ticket in `handed`: that was an earlier agent's of the same name,
/// and its replacement has it. Empty when it isn't paused on a limit now.
fn limit_stopped<'v>(
    status: &'v serde_json::Value,
    cook: &str,
    handed: &BTreeSet<String>,
) -> BTreeSet<&'v str> {
    let on_limit = |text: &serde_json::Value| match text {
        serde_json::Value::String(s) => is_limit_pause(s),
        other => is_limit_pause(&other.to_string()),
    };
    let list = |key: &str| status[key].as_array().into_iter().flatten();
    if !list("agents")
        .map(|a| &a["agent"])
        .any(|a| a["name"] == cook && on_limit(&a["paused"]))
    {
        return BTreeSet::new();
    }
    list("reports")
        .rev()
        .filter(|r| r["cook"] == cook)
        .take_while(|r| r["outcome"] == "paused" && on_limit(&r["text"]))
        .filter_map(|r| r["ticket"].as_str())
        .take_while(|id| !handed.contains(*id))
        .collect()
}

/// The steps of a move where kitchen can't move an agent in place.
trait Hands {
    /// The names of the agents in the project now.
    fn names(&self) -> Result<Vec<String>>;
    /// The new agent an earlier, failed try to move `cook` hired ([`tried_before`]).
    fn tried_before(&self, cook: &str) -> Result<Option<String>>;
    /// Hire `name` on the move's new account; `Some` is a problem in plain words.
    fn hire(&self, name: &str) -> Result<Option<String>>;
    /// Whether the agent `name` just hired is up and ready for tickets, waited for a while.
    fn checked_in(&self, name: &str) -> Result<bool>;
    /// The old agent's tickets read again: (interrupted before its retirement, still pending).
    fn recount(&self, cook: &str) -> Result<(Vec<InterruptedTicket>, Vec<String>)>;
    /// Whether `cook` is busy on a turn now.
    fn busy(&self, cook: &str) -> Result<bool>;
    fn prepare_handoff(&self, m: &Move, replacement: &str, pending: &[String]) -> Result<()>;
    /// The tickets `name` left unfinished when it was retired ([`interrupted_tickets`]).
    fn interrupted(&self, name: &str, pending: &[String]) -> Result<Vec<InterruptedTicket>>;
    fn retire(&self, name: &str) -> Result<()>;
    fn transfer_tasks(&self, from: &str, to: &str) -> Result<Vec<String>>;
    fn hand_off(&self, name: &str, text: &str, original: Option<&str>) -> Result<()>;
    /// Ticket the swarm's Concierge `text` from Yoke: an ask when `ask`, else a notice it may
    /// answer silently. A ticket that may have gone counts as sent, so it is never sent twice.
    fn tell_concierge(&self, text: &str, ask: bool) -> Result<Told>;
    /// Record, for the person, that the Concierge couldn't be told what Yoke left of the
    /// handover from `m`'s agent to `name`, or holds it while `paused` ([`lead_paused`]).
    fn concierge_unreached(&self, m: &Move, name: &str, paused: bool) -> Result<()>;
    /// Hold `m`'s agent, which may still run beside its replacement, for [`RETRY_AFTER`]
    /// ([`OLD_UNCONFIRMED`]).
    fn hold_old(&self, m: &Move) -> Result<()>;
}

/// Hire the replacement before stopping the old agent. Replay what retirement interrupted
/// after it has stopped, so a ticket completed during the hire isn't run twice. Returns the
/// replacement's name, or `None` when the old agent took a ticket during the check-in below
/// [`REPLACE_BUSY_AT`]: the unused replacement is stopped again and the agent keeps its turn.
fn rehire(
    h: &dyn Hands,
    m: &Move,
    before: &[InterruptedTicket],
    pending: &[String],
) -> Result<Option<String>> {
    let names = h.names()?;
    // An earlier try whose hire failed may have started its new agent all the same.
    if let Some(earlier) = h.tried_before(&m.cook)? {
        if names.contains(&earlier) {
            return Err(BridgeError::Failed(format!(
                "{HANDOFF_PROBLEM}A new agent from Yoke's earlier try may be running. Check the swarm before moving the agent again."
            )));
        }
    }
    let name = free_name(&m.cook, &names);
    let stays = |why: String| {
        let why = without_names(&why, &[(&name, "the new agent"), (&m.cook, "the agent")]);
        failed(&format!(
            "the agent {} \"{}\": the new agent couldn't start ({why})",
            stays(m),
            m.from_label
        ))
    };
    match h.hire(&name) {
        Ok(None) => {}
        Ok(Some(problem)) => return Err(stays(problem)),
        Err(e) => {
            eprintln!("yoke: couldn't confirm the hire of {name}: {e}");
            return Err(failed(&format!(
                "the agent {} \"{}\": the swarm didn't confirm the new agent. Yoke checks for it before trying again",
                self::stays(m),
                m.from_label
            )));
        }
    }
    // The old agent stops only once its replacement is up and taking tickets.
    // An error while checking (Stop, an unreadable swarm) stops the new agent too.
    let ready = h.checked_in(&name).unwrap_or(false);
    if !ready {
        // Stopped again, so a later try starts clean; if that fails, `tried_before` finds it.
        let gone = h.retire(&name).is_ok();
        return Err(failed(&format!(
            "the agent {} \"{}\": the new agent started but didn't report ready, so the agent keeps its work.{}",
            self::stays(m),
            m.from_label,
            if gone { "" } else { " Check the swarm for the new agent before moving it again" },
        )));
    }
    // An idle agent can take a ticket while the new one checks in. Retired now, it would be cut
    // off mid-turn and its work could be done twice, so below the line it keeps its turn. A
    // state that can't be read counts as busy.
    if m.at_percent.is_some_and(|p| p < REPLACE_BUSY_AT) && h.busy(&m.cook).unwrap_or(true) {
        if h.retire(&name).is_err() {
            return Err(failed(&format!(
                "the agent {} \"{}\": it took a ticket while the new agent started, and Yoke couldn't stop the new agent. Check the swarm for the new agent before moving it again",
                self::stays(m),
                m.from_label,
            )));
        }
        return Ok(None);
    }
    // What the old agent still holds is read again now the new one is ready: it may have
    // finished a ticket during the check-in. If that read fails, the first one stands.
    let (before, pending) = h.recount(&m.cook).unwrap_or_else(|e| {
        eprintln!("yoke: couldn't read {}'s tickets again: {e}", m.cook);
        (before.to_vec(), pending.to_vec())
    });
    let before: BTreeSet<String> = before.into_iter().map(|t| t.id).collect();
    let pending = pending.as_slice();
    // Keep enough context to recover if the app exits during the handoff, without copying
    // ticket bodies to another log. The swarm keeps the originals after retirement.
    if let Err(e) = h.prepare_handoff(m, &name, pending) {
        // Nothing has moved yet: the new agent stops again and the agent keeps its work.
        eprintln!("yoke: couldn't record the handover to {name}: {e}");
        let gone = h.retire(&name).is_ok();
        return Err(failed(&format!(
            "the agent {} \"{}\": Yoke couldn't record the handover, so the agent keeps its work{}",
            self::stays(m),
            m.from_label,
            if gone {
                ""
            } else {
                ". Check the swarm for the new agent before moving it again"
            },
        )));
    }
    // From here the new agent has taken over. What Yoke can't confirm goes to the swarm's
    // Concierge to check and hand over, never to the person.
    let mut left = Vec::new();
    let old_runs = h.retire(&m.cook).is_err();
    let (sent, tasks) = if old_runs {
        // It may still be running its tickets: handed to the new agent too, they could be done
        // twice, so none go, and the Concierge sees to both agents.
        left.push(format!(
            "Yoke couldn't confirm that {old} stopped, so it sent {name} none of {old}'s tickets{ids}. If {old} still runs, retire it before {name} takes them.",
            old = m.cook,
            ids = ticket_list(pending),
        ));
        (0, None)
    } else {
        hand_over(h, m, &name, &before, pending, &mut left)
    };
    let (note, ask) = concierge_note(m, &name, sent, tasks, &left, old_runs);
    let unreached = match h.tell_concierge(&note, ask) {
        Ok(Told::Reached) => None,
        // Queued for a paused lead that can't act until it resumes: the person hears it waits.
        Ok(Told::Paused) => Some(true),
        Err(e) => {
            eprintln!(
                "yoke: couldn't tell the Concierge about {}'s replacement: {e}",
                m.cook
            );
            Some(false)
        }
    };
    if let (true, Some(paused)) = (ask, unreached) {
        // The move itself landed: a log that can't be written doesn't undo it.
        if let Err(e) = h.concierge_unreached(m, &name, paused) {
            eprintln!("yoke: couldn't log that the Concierge wasn't told: {e}");
        }
    }
    if old_runs {
        if let Err(e) = h.hold_old(m) {
            eprintln!("yoke: couldn't hold {}, which may still run: {e}", m.cook);
        }
    }
    Ok(Some(name))
}

/// Give the replacement `name` the old agent's open tasks and the tickets its retirement
/// interrupted, in order, each told to be checked before it is acted on. Returns how many
/// tickets went and how many tasks moved (`None` when that couldn't be confirmed), and adds to
/// `left` what Yoke couldn't confirm.
fn hand_over(
    h: &dyn Hands,
    m: &Move,
    name: &str,
    before: &BTreeSet<String>,
    pending: &[String],
    left: &mut Vec<String>,
) -> (usize, Option<usize>) {
    // A tracker that doesn't answer (bd waits behind another writer) doesn't hold back the
    // tickets: the new agent is told to take the tasks over itself.
    let tasks = h.transfer_tasks(&m.cook, name);
    if let Err(error) = &tasks {
        eprintln!(
            "yoke: couldn't confirm task handover from {} to {name}: {error}",
            m.cook
        );
        left.push(format!(
            "Yoke couldn't move {}'s open tasks on the Board to {name}; {name} was asked to take them itself.",
            m.cook
        ));
    }
    let read = h
        .interrupted(&m.cook, pending)
        .or_else(|_| h.interrupted(&m.cook, pending));
    let read_failed = read.is_err();
    let tickets: Vec<_> = match read {
        Ok(found) => found
            .into_iter()
            .filter(|t| !before.contains(t.id.as_str()))
            .collect(),
        Err(e) => {
            // Even with no ticket seen before, the retirement may have cut one off.
            eprintln!("yoke: couldn't read {}'s interrupted tickets: {e}", m.cook);
            left.push(format!(
                "Yoke couldn't read which of {}'s tickets its retirement cut off{}, so none went to {name}.",
                m.cook,
                ticket_list(pending),
            ));
            Vec::new()
        }
    };
    // Its tickets were seen before the retirement but none can be found cut off by it now.
    if !read_failed && !pending.is_empty() && tickets.is_empty() {
        left.push(format!(
            "Yoke couldn't confirm which of {}'s tickets its retirement cut off{}, so none went to {name}.",
            m.cook,
            ticket_list(pending),
        ));
    }
    let mut handoff = m.clone();
    handoff.active = tickets.first().map(|t| t.id.clone());
    let mut brief = handoff_text(&handoff);
    match &tasks {
        Ok(tasks) if !tasks.is_empty() => brief.push_str(&format!(
            "\n\nThese tasks are now assigned to you. {}.",
            tasks.join(", ")
        )),
        Ok(_) => {}
        Err(_) => brief.push_str(&format!(
            "\n\nYoke couldn't move {}'s open tasks to you: assign them to yourself.",
            m.cook
        )),
    }
    let tasks = tasks.ok().map(|t| t.len());
    if tickets.is_empty() {
        if let Some(active) = &m.active {
            brief.push_str(&format!(
                " Check whether its previous ticket {active} still needs attention."
            ));
        }
        if h.hand_off(name, &brief, None).is_err() {
            left.push(format!(
                "Yoke couldn't confirm that {name} got its handover brief: tell it that it takes over from {}.",
                m.cook
            ));
        }
        return (0, tasks);
    }
    for (i, ticket) in tickets.iter().enumerate() {
        let from = ticket
            .from
            .as_deref()
            .map(|from| format!(" from {from}"))
            .unwrap_or_default();
        let lead = if i == 0 {
            format!("{brief}\n\n")
        } else {
            String::new()
        };
        let text = format!(
            "{lead}Continue interrupted ticket {}{from}. It may be stale: check it against its PR and the Board, and what was already done, before acting.\n\n{}",
            ticket.id, ticket.text,
        );
        if h.hand_off(name, &text, Some(&ticket.short_id)).is_err() {
            // One that may have gone isn't sent again: the Concierge checks the rest, in order.
            let rest: Vec<String> = tickets[i..].iter().map(|t| t.id.clone()).collect();
            left.push(format!(
                "Yoke couldn't confirm that {name} got {}'s interrupted tickets{}.",
                m.cook,
                ticket_list(&rest),
            ));
            return (i, tasks);
        }
    }
    (tickets.len(), tasks)
}

/// " (tickets a, b)" for the Concierge, or nothing when there are none.
fn ticket_list(ids: &[String]) -> String {
    match ids {
        [] => String::new(),
        [one] => format!(" (ticket {one})"),
        many => format!(" (tickets {})", many.join(", ")),
    }
}

/// The swarm's Concierge's one ticket about a replacement: who replaced whom and why, what
/// reached the new agent, and what Yoke couldn't confirm, for the Concierge to check and hand
/// over. It names no account. `true` when it asks the Concierge to act.
fn concierge_note(
    m: &Move,
    name: &str,
    sent: usize,
    tasks: Option<usize>,
    left: &[String],
    old_runs: bool,
) -> (String, bool) {
    let why = m.at_percent.map_or_else(
        || "its Claude login hit its usage limit".to_string(),
        |p| format!("its Claude login reached {p}% of its usage limit"),
    );
    let count = |n: usize, one: &str, many: &str| match n {
        1 => format!("1 {one}"),
        n => format!("{n} {many}"),
    };
    let tasks = match tasks {
        Some(0) | None => String::new(),
        Some(n) => format!(" and {}", count(n, "task", "tasks")),
    };
    // Nothing went to the new agent while the old one may still run, so the note says only that
    // it started.
    let head = if old_runs {
        format!(
            "Yoke started {name} to replace {old} because {why}.",
            old = m.cook
        )
    } else {
        format!(
            "Yoke replaced {old} with {name} because {why}. {name} got {tickets}{tasks}, and was told to check each against its PR and the Board before acting.",
            old = m.cook,
            tickets = count(sent, "interrupted ticket", "interrupted tickets"),
        )
    };
    if left.is_empty() {
        return (head, false);
    }
    (
        format!(
            "{head} {} Check each against its PR and the Board, then hand {name} what still needs doing. Tell the person only what needs them.",
            left.join(" ")
        ),
        true,
    )
}

/// `text` with each kitchen name in `names` that stands as a word of its own replaced by its plain
/// words, so a reason quoted from the kitchen doesn't show the banner a name the person never gave.
/// A path or host that contains the name (`/projects/web`, `web.local`) stays whole. Matching is
/// exact-case on purpose: agent names are often ordinary words, and the kitchen echoes a name as
/// it was given.
fn without_names(text: &str, names: &[(&str, &str)]) -> String {
    let word = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '/' | '.');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(word) {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let end = rest.find(|c: char| !word(c)).unwrap_or(rest.len());
        let token = &rest[..end];
        // A sentence's full stop isn't part of the name it follows.
        let bare = token.trim_end_matches('.');
        match names.iter().find(|(n, _)| *n == bare) {
            Some((_, plain)) => {
                out.push_str(plain);
                out.push_str(&token[bare.len()..]);
            }
            None => out.push_str(token),
        }
        rest = &rest[token.len()..];
    }
    out.push_str(rest);
    out
}

/// What the banner says about a handover that has started but not finished.
fn handover_detail(pending: &[String]) -> String {
    format!(
        "Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again.{}",
        pending_detail(pending)
    )
}

fn pending_detail(pending: &[String]) -> String {
    if pending.is_empty() {
        String::new()
    } else {
        format!(" Tickets seen before retirement: {}.", pending.join(", "))
    }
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

/// The error a failed step gives the banner, without raw output.
pub fn failed(what: &str) -> BridgeError {
    BridgeError::Failed(format!("Yoke couldn't move the agent: {what}."))
}

/// A project's agents as the planner sees them. The lead never moves: a Claude conversation
/// can't follow its agent to another account, and the lead resumed there stops at a prompt Yoke
/// never answers, leaving the swarm with no working lead.
fn cooks_of(project: &str, st: KitchenStatus) -> impl Iterator<Item = Cook> + '_ {
    st.agents.into_iter().filter(|a| a.role != "sous").map(|a| {
        let busy = a.state == "busy" || a.active.is_some();
        Cook {
            busy,
            ..cook_of(project, a)
        }
    })
}

fn cook_of(project: &str, a: crate::bridge::AgentState) -> Cook {
    Cook {
        project: project.to_string(),
        running: matches!(a.state.as_str(), "idle" | "busy"),
        name: a.name,
        backend: a.backend,
        account: a.account,
        paused: a.paused,
        active: a.active,
        lead_stays: false,
        kept: false,
        busy: false,
        unsaved_used: None,
        owner: a.owner.map(|o| Who {
            name: o.name,
            user_id: o.user_id,
        }),
    }
}

/// How a move would treat one agent, or why it stays where it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanHow {
    /// A replacement starts on the new account and takes over its tickets and tasks.
    Replaced,
    /// A failed move or a Move back: the watcher leaves it until the person presses Move paused
    /// agents once it has paused on its limit, or, after a move that couldn't start, for an hour.
    Held,
    /// The person keeps it paused on its limit: nothing moves it.
    Kept,
    /// The Concierge, the swarm's lead: it never moves ([`cooks_of`]).
    Concierge,
    Codex,
    NotYours,
    /// It runs on an account Yoke hasn't saved, so Yoke can't read how full it is.
    Unsaved,
    /// Neither running nor paused on a limit.
    NotRunning,
}

/// One agent in [`move_plan`]: where it runs, and [`PlanHow`].
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Planned {
    pub project: String,
    pub cook: String,
    /// The account it runs on, as Settings → Accounts names it by id.
    pub account: String,
    pub how: PlanHow,
}

/// From this many percent used, a busy agent at the switch threshold is replaced at once; below
/// it, once its turn ends.
pub const REPLACE_BUSY_AT: u8 = 98;

/// How long a replacement has to report ready before the old agent would be retired.
const CHECK_IN: std::time::Duration = if cfg!(test) {
    std::time::Duration::from_millis(400)
} else {
    std::time::Duration::from_secs(120)
};

/// An agent as [`classify`] needs it: the planner's view plus what only the plan asks.
pub struct PlanInput {
    pub cook: Cook,
    pub concierge: bool,
}

/// What [`move_next`] would do with each agent, by the same rules: the Concierge, Codex agents,
/// someone else's agents and agents on an account Yoke hasn't saved never move; a held agent
/// waits for the person. Every other agent is replaced, as [`Live::apply`] does.
pub fn classify(
    agents: &[PlanInput],
    saved: &BTreeSet<String>,
    me: Option<&Who>,
    held: &BTreeSet<(String, String)>,
    kept: &BTreeSet<(String, String)>,
) -> Vec<Planned> {
    agents
        .iter()
        .map(|p| {
            let c = &p.cook;
            let backend = c.backend.as_deref().unwrap_or("claude");
            let account = c
                .account
                .clone()
                .unwrap_or_else(|| accounts::default_id(backend));
            let limit_paused = c.paused.as_deref().is_some_and(is_limit_pause);
            let how = if p.concierge {
                PlanHow::Concierge
            } else if backend != "claude" {
                PlanHow::Codex
            } else if !me.is_some_and(|me| c.owner.as_ref().is_some_and(|o| same_person(o, me))) {
                PlanHow::NotYours
            } else if !saved.contains(&account) {
                PlanHow::Unsaved
            } else if !c.running && !limit_paused {
                PlanHow::NotRunning
            } else if kept.contains(&(c.project.clone(), c.name.clone())) {
                PlanHow::Kept
            } else if held.contains(&(c.project.clone(), c.name.clone())) {
                PlanHow::Held
            } else {
                PlanHow::Replaced
            };
            Planned {
                project: c.project.clone(),
                cook: c.name.clone(),
                account,
                how,
            }
        })
        .collect()
}

/// [`classify`] for this Mac's projects, read now.
pub fn move_plan(b: &KitchenBridge) -> Result<Vec<Planned>> {
    let store = b.store();
    let me = crate::owners::current(b);
    // The spend caps already read: the plan asks nothing of its own.
    let accts = crate::spend::annotate(accounts::list(store, &b.cook_usage())?, true);
    let mut agents = Vec::new();
    for p in store
        .load_projects()?
        .unwrap_or_default()
        .iter()
        .filter(|p| p.is_local())
    {
        let Ok(mut st) = b.status(p) else {
            continue;
        };
        crate::hired_on::stamp(store, p, &mut st)?;
        crate::owners::stamp_mine(store, &p.id, &mut st)?;
        agents.extend(plan_inputs(&p.id, st, &accts));
    }
    let saved = accts.into_iter().map(|a| a.view.account.id).collect();
    Ok(classify(
        &agents,
        &saved,
        me.as_ref(),
        &held_agents(store, now_secs())?,
        &kept_agents(store)?,
    ))
}

/// Whether the lead is paused on a limit, where it stays ([`cooks_of`]) until the limit resets.
/// One an earlier Yoke asked Kitchen to cut over, still moving, isn't logged as staying.
fn lead_stays(a: &crate::bridge::AgentState) -> bool {
    a.role == "sous"
        && a.paused.as_deref().is_some_and(is_limit_pause)
        && !a.lead_cutover().is_some_and(|s| s.moving)
}

/// A project's agents as [`classify`] sees them, read as the watcher reads them: a paused one on
/// a used-up spend cap is paused on a limit ([`spend_pauses`]), so the plan names the move the
/// watcher or Move paused agents would make, not "not running".
fn plan_inputs(project: &str, mut st: KitchenStatus, accts: &[Listed]) -> Vec<PlanInput> {
    spend_pauses(&mut st, accts);
    st.agents
        .into_iter()
        .map(|a| plan_input(project, a))
        .collect()
}

/// One agent as [`classify`] sees it. The lead stays, as [`cooks_of`] leaves it out.
fn plan_input(project: &str, a: crate::bridge::AgentState) -> PlanInput {
    PlanInput {
        concierge: a.role == "sous",
        cook: cook_of(project, a),
    }
}

/// Moves agents through the kitchens and records on this Mac.
pub struct Live<'a> {
    pub b: &'a KitchenBridge,
    pub stop: &'a crate::stop::Stop,
    /// Where a release that couldn't give an agent back its message says so to the host; none
    /// in tests that don't look.
    pub threads: Option<&'a crate::chat::Threads>,
}

impl Mover for Live<'_> {
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }

    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        held_agents(self.b.store(), now_secs())
    }

    fn just_moved(&self) -> Result<BTreeSet<(String, String)>> {
        just_moved(&move_log(self.b.store())?, now_secs())
    }

    fn switch_at(&self) -> Option<f64> {
        self.b.config().switch_at().map(f64::from)
    }

    fn move_paused(&self) -> Option<bool> {
        self.b.config().move_paused
    }

    fn kept(&self) -> Result<BTreeSet<(String, String)>> {
        kept_agents(self.b.store())
    }

    fn full_until(&self) -> Result<BTreeMap<String, i64>> {
        full_until(self.b.store(), "")
    }

    fn set_full_until(&self, until: &BTreeMap<String, i64>) -> Result<()> {
        set_full_until(self.b.store(), "", until)
    }

    /// Agents of this Mac's projects (saved accounts are for agents on this Mac), with the
    /// account each runs on and the owner Yoke recorded for it, and any lead move an earlier Yoke
    /// asked for reconciled from the live status. The lead itself is never moved ([`cooks_of`]).
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
        let store = self.b.store();
        let me = crate::owners::current(self.b);
        let mut cooks = Vec::new();
        let projects = store.load_projects()?.unwrap_or_default();
        let pending = pending_leads(&move_log(store)?);
        let mut observed = BTreeMap::new();
        let usage = self.b.cook_usage();
        let accts = crate::spend::annotate(accounts::list(store, &usage)?, self.stopped());
        for p in projects.iter().filter(|p| p.is_local()) {
            let Ok(mut st) = self.b.status(p) else {
                continue;
            };
            crate::hired_on::stamp(store, p, &mut st)?;
            spend_pauses(&mut st, &accts);
            crate::owners::stamp_mine(store, &p.id, &mut st)?;
            let lead_pending = pending.contains_key(&p.id);
            if lead_pending {
                observed.insert(
                    p.id.clone(),
                    st.agents.iter().find_map(|a| a.lead_cutover()).cloned(),
                );
            }
            let waiting = st.agents.iter().filter(|a| !lead_pending && lead_stays(a));
            cooks.extend(waiting.map(|a| Cook {
                lead_stays: true,
                ..cook_of(&p.id, a.clone())
            }));
            cooks.extend(cooks_of(&p.id, st));
        }
        if !pending.is_empty() {
            let _guard = MOVE.lock().unwrap_or_else(|e| e.into_inner());
            let current = pending_leads(&move_log(store)?);
            for (project, entry) in pending {
                // Status can settle only a request that was already recorded when it
                // was read, and hasn't been replaced in the meantime.
                if current.get(&project) == Some(&entry) {
                    let (request, how) = entry;
                    let status = observed.get(&project).map(Option::as_ref).or_else(|| {
                        (!projects.iter().any(|p| p.id == project && p.is_local())).then_some(None)
                    });
                    finish_lead(store, &request, how, status, now_secs())?;
                }
            }
        }
        let now = now_secs();
        for c in &mut cooks {
            let Some(name) = c.account.as_deref() else {
                continue;
            };
            if !accts.iter().any(|a| a.view.account.id == name) {
                c.unsaved_used = fullness(&remote::view(name, name, name, &usage, now), now);
            }
        }
        Ok((cooks, accts, me))
    }

    fn apply(&self, m: &Move, _how: &str) -> Result<Applied> {
        // The watcher and buttons can request a move together. Keep the local cutover
        // serialized from the fresh roster check through the ticket handover.
        if m.cook != "sous" && self.stopped() {
            return Err(failed("Stop is on"));
        }
        let _move = MOVE.lock().unwrap_or_else(|e| e.into_inner());
        TRIED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(m.project.clone(), m.cook.clone()));
        let (b, store) = (self.b, self.b.store());
        if m.cook == "sous" && pending_leads(&move_log(store)?).contains_key(&m.project) {
            return Ok(Applied::LeadPending);
        }
        if self.stopped() {
            return Err(failed("Stop is on"));
        }
        let p = store.get_project(&m.project)?;
        if !p.is_local() {
            return Err(failed("saved accounts are for this Mac's agents"));
        }
        let k = b.kitchen_of(&p)?;
        let mut status = b.status(&p)?;
        crate::hired_on::stamp(store, &p, &mut status)?;
        let owner = crate::owners::current(b)
            .ok_or_else(|| failed("the current owner couldn't be read"))?;
        crate::owners::stamp_mine(store, &p.id, &mut status)?;
        let source = status
            .agents
            .iter()
            .find(|a| a.name == m.cook)
            .ok_or_else(|| failed("the agent changed"))?;
        if source.backend.as_deref().unwrap_or("claude") != "claude"
            || !source.owner.as_ref().is_some_and(|o| {
                same_person(
                    &Who {
                        name: o.name.clone(),
                        user_id: o.user_id.clone(),
                    },
                    &owner,
                )
            })
        {
            return Err(failed("the agent's owner or runtime changed"));
        }
        let lead = source.role == "sous" || source.name == "sous";
        if lead && source.lead_cutover().is_some_and(|s| s.moving) {
            return Ok(Applied::LeadPending);
        }
        if source.account.as_deref() != accounts::saved_id(Some(&m.from)) {
            return Err(failed("the agent's account changed"));
        }
        if m.at_percent.is_some()
            && !matches!(source.state.as_str(), "idle" | "busy")
            && !source.paused.as_deref().is_some_and(is_limit_pause)
        {
            return Err(failed("the agent's state changed"));
        }
        if lead {
            // Resumed on another account, its conversation stops at a prompt Yoke never answers.
            return Err(failed("the lead keeps its account"));
        }
        // Every other agent is replaced. A Claude conversation can't follow its agent to another
        // account: resumed there, Claude Code stops at "This session belongs to another account",
        // a prompt Yoke never answers, and the agent takes no more tickets. A move never stays on
        // one login: `pick_at` never picks the source's other name ([`twin`]).
        // A busy agent finishes its turn first, unless that turn could run its account out:
        // replaced mid-turn, its half-done work (tickets sent, a push) could be done twice.
        let busy = source.state == "busy" || source.active.is_some();
        if busy && source.paused.is_none() && m.at_percent.is_some_and(|p| p < REPLACE_BUSY_AT) {
            return Ok(Applied::Waits);
        }
        let full = b.kitchen_call(&k.host, &k.name, &["status", "--full"])?;
        let before = interrupted_tickets(&full, &m.cook, &[])?;
        let pending = pending_tickets(&full, &m.cook, &handed_over(store, &m.project)?)?;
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
            cook: &m.cook,
            project: &p,
            kitchen: &k,
            folder,
            profile,
            to: &m.to,
            owner: Some(owner),
            stop: self.stop,
        };
        rehire(&hands, m, &before, &pending).map(|name| match name {
            Some(name) => Applied::Moved(Some(name)),
            None => Applied::Waits,
        })
    }

    fn log(&self, m: &Move, how: &str) -> Result<()> {
        let key = (m.project.clone(), m.cook.clone());
        TRIED.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
        let old_runs = HOLD_OLD
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
        log_moved(self.b.store(), m, how, now_secs(), old_runs)
    }

    fn signed_in(&self, to: &AccountView) -> Option<SignIn> {
        accounts::claude_signed_in(&to.account)
    }

    fn log_stay(&self, stay: &Stay) -> Result<()> {
        static LOGGED: std::sync::Mutex<BTreeMap<String, i64>> =
            std::sync::Mutex::new(BTreeMap::new());
        let mut logged = LOGGED.lock().unwrap_or_else(|e| e.into_inner());
        log_stay(self.b.store(), stay, now_secs(), &mut logged)
    }

    /// Kitchen keeps a limit pause until it is released, which reports the ticket the agent held
    /// as interrupted; that ticket is sent to it again. Logged as a stay, which no move, Move back
    /// or retry counts.
    fn release(&self, c: &Cook) -> Result<()> {
        let store = self.b.store();
        // A move under way finishes first: resumed beside its replacement, the agent would do
        // the same work twice.
        let _move = MOVE.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopped() {
            return Err(failed("Stop is on"));
        }
        if replaced(store, &c.project, &c.name, now_secs())? {
            return Err(failed("a replacement may already have its work"));
        }
        let k = self.b.kitchen_of(&store.get_project(&c.project)?)?;
        let link = |original: &str, ticket: &str| {
            let sent = Sent {
                message_id: String::new(),
                ticket: ticket.into(),
            };
            let ticket = sent.ticket_id().ok_or_else(|| failed("no ticket ID"))?;
            let route = TicketRoute {
                ticket,
                cook: c.name.clone(),
                at: crate::chat::now_ms(),
            };
            record_ticket_move(store, &c.project, original, route)
        };
        let problem = release_in_place(
            &|args| self.b.kitchen_call(&k.host, &k.name, args),
            &|| self.stopped(),
            &link,
            &c.name,
        )?;
        record_release(store, self.threads, c, problem);
        Ok(())
    }

    /// One line per account and reason an hour: the watcher looks every few minutes.
    fn log_refused(&self, m: &Move, why: SignIn) -> Result<()> {
        static LOGGED: std::sync::Mutex<BTreeMap<String, i64>> =
            std::sync::Mutex::new(BTreeMap::new());
        let now = now_secs();
        let mut logged = LOGGED.lock().unwrap_or_else(|e| e.into_inner());
        let key = format!("{}\t{why:?}", m.to);
        if logged.get(&key).is_some_and(|at| now - at < 3600) {
            return Ok(());
        }
        logged.insert(key, now);
        let detail = (why == SignIn::Unchecked).then_some(UNCHECKED);
        log_move_detail(self.b.store(), m, REFUSED, now, detail)
    }

    fn log_failure(&self, m: &Move, error: &BridgeError) -> Result<()> {
        let tried = TRIED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(m.project.clone(), m.cook.clone()));
        log_failed(self.b.store(), m, error, tried.as_deref(), now_secs())
    }
}

/// Log a move that `error` ended, with the name of the new agent it tried to hire, if any. A failed
/// handover holds the agent for the person; anything else is marked to be tried again
/// ([`held_agents`]). A retry is safe: an agent moved in place, or a lead whose change went
/// through, no longer sits on the full account, and a retry first looks for the new agent an
/// earlier try may have started ([`tried_before`]).
fn log_failed(
    store: &Store,
    m: &Move,
    error: &BridgeError,
    tried: Option<&str>,
    at: i64,
) -> Result<()> {
    let detail = if m.cook == "sous" {
        Some("The lead account change couldn't start. Check the lead's live screen and the destination account.")
    } else {
        match error {
            BridgeError::Failed(message) => message.strip_prefix(HANDOFF_PROBLEM),
            _ => None,
        }
    };
    let retry = m.cook == "sous" || detail.is_none();
    log_move_line(store, m, "failed", at, detail, retry.then_some(tried))
}

/// The new agent a try to move `cook` hired, in the failed tries since its last move or Move
/// back: a later failure, such as this check's own, doesn't make Yoke forget it.
fn tried_before(store: &Store, project: &str, cook: &str) -> Result<Option<String>> {
    let text = move_log(store)?;
    Ok(text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|v| v["project"] == project && v["cook"] == cook && v["how"] != REFUSED)
        .take_while(|v| v["how"] == "failed")
        .find_map(|v| v["replacement"].as_str().map(str::to_owned)))
}

/// [`Hands`] on a real kitchen, recording the replacement's owner and account as Add agent does.
struct LiveHands<'a> {
    b: &'a KitchenBridge,
    /// The agent being replaced.
    cook: &'a str,
    project: &'a crate::store::Project,
    kitchen: &'a crate::store::KitchenRef,
    folder: String,
    profile: crate::agents::Profile,
    to: &'a str,
    owner: Option<Who>,
    stop: &'a crate::stop::Stop,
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

    fn tried_before(&self, cook: &str) -> Result<Option<String>> {
        tried_before(self.b.store(), &self.project.id, cook)
    }

    fn hire(&self, name: &str) -> Result<Option<String>> {
        if self.stop.is_stopped() {
            return Err(failed("Stop is on"));
        }
        let (b, store, id) = (self.b, self.b.store(), &self.project.id);
        let account = Some(self.to);
        // A hire that fails may still have started the agent: a retry checks for it first.
        TRIED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((id.clone(), self.cook.to_string()), name.to_string());
        match crate::agents::hire_as(b, self.project, name, &self.folder, account, &self.profile)? {
            crate::agents::Hire::Problem { message, .. } => Ok(Some(message)),
            crate::agents::Hire::Hired => {
                crate::owners::hired(store, id, name, self.owner.clone())?;
                crate::hired_on::hired(store, id, name, accounts::saved_id(Some(self.to)))?;
                Ok(None)
            }
        }
    }

    fn checked_in(&self, name: &str) -> Result<bool> {
        let until = std::time::Instant::now() + CHECK_IN;
        loop {
            if self.stop.is_stopped() {
                return Err(failed("Stop is on"));
            }
            let up = self.b.status(self.project)?.agents.into_iter().any(|a| {
                a.name == name && a.state == "idle" && a.blocked.is_none() && a.paused.is_none()
            });
            if up || std::time::Instant::now() >= until {
                return Ok(up);
            }
            std::thread::sleep(CHECK_IN / 40);
        }
    }

    fn recount(&self, cook: &str) -> Result<(Vec<InterruptedTicket>, Vec<String>)> {
        let (k, store) = (self.kitchen, self.b.store());
        let full = self
            .b
            .kitchen_call(&k.host, &k.name, &["status", "--full"])?;
        let handed = handed_over(store, &self.project.id)?;
        Ok((
            interrupted_tickets(&full, cook, &[])?,
            pending_tickets(&full, cook, &handed)?,
        ))
    }

    fn busy(&self, cook: &str) -> Result<bool> {
        let st = self.b.status(self.project)?;
        let a = st
            .agents
            .iter()
            .find(|a| a.name == cook)
            .ok_or_else(|| failed("the agent changed"))?;
        Ok(a.state == "busy" || a.active.is_some())
    }

    fn interrupted(&self, name: &str, pending: &[String]) -> Result<Vec<InterruptedTicket>> {
        let full = self.b.kitchen_call(
            &self.kitchen.host,
            &self.kitchen.name,
            &["status", "--full"],
        )?;
        interrupted_tickets(&full, name, pending)
    }

    fn prepare_handoff(&self, m: &Move, replacement: &str, pending: &[String]) -> Result<()> {
        let detail = handover_detail(pending);
        log_move_line(
            self.b.store(),
            m,
            HANDOFF_PENDING,
            now_secs(),
            Some(&detail),
            Some(Some(replacement)),
        )
    }

    fn tell_concierge(&self, text: &str, ask: bool) -> Result<Told> {
        if self.stop.is_stopped() {
            return Err(failed("Stop is on"));
        }
        tell_concierge(self.b, self.project, text, ask)
    }

    fn concierge_unreached(&self, m: &Move, name: &str, paused: bool) -> Result<()> {
        let why = if paused { UNREACHED_PAUSED } else { UNREACHED };
        log_unreached_why(self.b.store(), &m.project, name, &m.cook, now_secs(), why)
    }

    fn hold_old(&self, m: &Move) -> Result<()> {
        HOLD_OLD
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((m.project.clone(), m.cook.clone()));
        Ok(())
    }

    fn retire(&self, name: &str) -> Result<()> {
        if self.stop.is_stopped() {
            return Err(failed("Stop is on"));
        }
        crate::agents::clock_out(self.b, self.project, name, true)?;
        let store = self.b.store();
        let owner = crate::owners::retired(store, &self.project.id, name);
        let account = crate::hired_on::retired(store, &self.project.id, name);
        if let Err(e) = owner.and(account) {
            eprintln!("yoke: couldn't update the records for retired agent {name}: {e}");
        }
        Ok(())
    }

    fn transfer_tasks(&self, from: &str, to: &str) -> Result<Vec<String>> {
        let check_stop = || {
            if self.stop.is_stopped() {
                Err(failed("Stop is on"))
            } else {
                Ok(())
            }
        };
        check_stop()?;
        crate::beads::transfer_tasks(self.b, self.project, from, to, check_stop)
    }

    fn hand_off(&self, name: &str, text: &str, original: Option<&str>) -> Result<()> {
        if self.stop.is_stopped() {
            return Err(failed("Stop is on"));
        }
        let k = self.kitchen;
        let ticket = self
            .b
            .kitchen_call(&k.host, &k.name, &["ticket", "--", name, text])?;
        if let Some(original) = original {
            let sent = Sent {
                message_id: String::new(),
                ticket,
            };
            let unlinked = || {
                BridgeError::Failed(format!(
                "{HANDOFF_PROBLEM}Ticket {original} was queued to the new agent, but Yoke couldn't save its new Chat reference. Check the new agent's queue before sending any remaining tickets."
            ))
            };
            let ticket = sent.ticket_id().ok_or_else(unlinked)?;
            record_ticket_move(
                self.b.store(),
                &self.project.id,
                original,
                TicketRoute {
                    ticket,
                    cook: name.into(),
                    at: crate::chat::now_ms(),
                },
            )
            .map_err(|_| unlinked())?;
        }
        Ok(())
    }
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
            // Only the watcher releases; a press moves.
            Outcome::Released { .. }
            | Outcome::LeadPending
            | Outcome::Nothing
            | Outcome::Stopped => break,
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
                keeps_folder: false,
                token_filed_at: None,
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
            same_login_as: None,
            mac_login: false,
            sign_in: None,
            token_ends: None,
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
            running: true,
            owner,
            lead_stays: false,
            kept: false,
            busy: false,
            unsaved_used: None,
        }
    }

    const SPEND: &str = "rate_limit: You've hit your monthly spend limit";
    const WINDOW: &str = "rate_limit: You've hit your 5-hour limit";

    #[test]
    fn the_plan_says_how_each_agent_would_move_or_why_it_stays() {
        let input = |cook: Cook, concierge| PlanInput { cook, concierge };
        let other = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        let codex = Cook {
            backend: Some("codex".into()),
            ..cook("cx", None, None, Some(me()))
        };
        let stopped = Cook {
            running: false,
            ..cook("gone", None, None, Some(me()))
        };
        let agents = [
            input(cook("lead", None, None, Some(me())), true),
            input(codex, false),
            input(cook("theirs", None, None, Some(other)), false),
            input(cook("nobody", None, None, None), false),
            input(cook("stray", Some("unsaved"), None, Some(me())), false),
            input(cook("back", None, None, Some(me())), false),
            input(stopped, false),
            input(cook("paused", None, Some(SPEND), Some(me())), false),
            input(cook("calm", None, None, Some(me())), false),
            input(cook("busy", None, None, Some(me())), false),
        ];
        let saved = ["claude-default".to_string(), "w".to_string()].into();
        let held = [("p".to_string(), "back".to_string())].into();
        let plan = classify(&agents, &saved, Some(&me()), &held, &BTreeSet::new());
        let got: Vec<_> = plan.iter().map(|p| (p.cook.as_str(), p.how)).collect();
        use PlanHow::*;
        assert_eq!(
            got,
            [
                ("lead", Concierge),
                ("cx", Codex),
                ("theirs", NotYours),
                ("nobody", NotYours),
                ("stray", Unsaved),
                ("back", Held),
                ("gone", NotRunning),
                // A conversation can't follow an agent to another account: paused, idle or busy,
                // it is replaced. The lead never moves.
                ("paused", Replaced),
                ("calm", Replaced),
                ("busy", Replaced),
            ]
        );
        assert_eq!(plan[1].account, "codex-default");
        assert_eq!(plan[4].account, "unsaved");
        // Neither the watcher nor the button moves an agent that isn't running, held or not.
        let gone_held = [("p".to_string(), "gone".to_string())].into();
        let gone = PlanInput {
            cook: agents[6].cook.clone(),
            ..agents[6]
        };
        assert_eq!(
            classify(&[gone], &saved, Some(&me()), &gone_held, &BTreeSet::new())[0].how,
            NotRunning
        );
        assert!(
            classify(&agents[7..8], &saved, None, &held, &BTreeSet::new())
                .iter()
                .all(|p| p.how == NotYours)
        );
    }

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

    #[test]
    fn a_lead_never_moves_even_where_its_kitchen_can_cut_it_over() {
        let status = |lead: &str| {
            let mut st = crate::bridge::parse_status(&format!(
                r#"{{"agents":[{{"name":"sous","role":"sous","state":"busy","active":"t1"{lead}}}]}}"#
            ))
            .unwrap();
            st.agents[0].owner = Some(crate::owners::OwnerView {
                name: me().name,
                user_id: me().user_id,
                this_mac: false,
            });
            st
        };
        let ready = r#","lead_cutover":{"account":"office","moving":false}"#;
        let moving = r#","lead_cutover":{"account":"office","moving":true}"#;
        for lead in [ready, moving, ""] {
            assert_eq!(cooks_of("p", status(lead)).count(), 0, "{lead}");
            let input = plan_input("p", status(lead).agents.remove(0));
            let saved = ["claude-default".to_string()].into();
            let empty = BTreeSet::new();
            let plan = classify(&[input], &saved, Some(&me()), &empty, &empty);
            assert_eq!(plan[0].how, PlanHow::Concierge, "{lead}");
        }
    }

    #[test]
    fn an_agent_hired_on_another_account_isnt_moved_off_this_macs_full_login() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let saved = serde_json::json!({ "accounts": [
            { "id": "team", "provider": "claude", "label": "Team", "dir": "/acc/team" },
        ]});
        write_json(&dir.path().join("accounts.json"), &saved).unwrap();
        // The person hired these agents themselves, under their own name for the account.
        let file = r#"{"accounts":{"office":{"launcher":["env","CLAUDE_CONFIG_DIR=/acc/team"]}}}"#;
        std::fs::write(dir.path().join("kitchen.json"), file).unwrap();
        let project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "P", "folder": "/p", "kitchen": { "host": "local", "name": "k" },
        }))
        .unwrap();
        let cooks = |agents: &str| {
            let mut st =
                crate::bridge::parse_status(&format!(r#"{{"agents":[{agents}]}}"#)).unwrap();
            crate::hired_on::stamp_in(&store, &project, &mut st, dir.path()).unwrap();
            for a in &mut st.agents {
                a.owner = Some(crate::owners::OwnerView {
                    name: me().name,
                    user_id: me().user_id,
                    this_mac: false,
                });
            }
            cooks_of("p", st).collect::<Vec<_>>()
        };
        let accts = [
            acct("claude-default", "This Mac's Claude login", Some(100.0)),
            acct("team", "Team", Some(40.0)),
            acct("w", "Work", Some(5.0)),
        ];
        let moved = |agents: &str| {
            pick_at(&cooks(agents), &accts, Some(&me()), NOW, Some(90.0)).map(|m| (m.cook, m.from))
        };
        let busy = r#"{"name":"busy","state":"busy","active":"t1","account":"office"}"#;
        let idle = r#"{"name":"idle","state":"idle","queued":0,"account":"office"}"#;
        assert_eq!(moved(&format!("{busy},{idle}")), None);
        // One on this Mac's own login still moves.
        let usual = r#"{"name":"usual","state":"busy","active":"t2","account":null}"#;
        assert_eq!(
            moved(&format!("{busy},{idle},{usual}")),
            Some(("usual".to_string(), "claude-default".to_string()))
        );
        // So does one paused on its own account's limit, and the log says which account that was.
        let hit = |account: &str| {
            let agent = serde_json::json!({
                "name": "hit", "state": "paused", "paused": SPEND, "account": account,
            });
            moved(&agent.to_string())
        };
        assert_eq!(hit("office"), Some(("hit".into(), "team".into())));
        // Yoke can't say how full an account it hasn't saved is, or move the agent back to it.
        assert_eq!(hit("elsewhere"), None);
    }

    #[test]
    fn an_agent_plain_kitchen_status_shows_paused_on_a_used_up_week_is_moved() {
        let plain = include_str!("../../test-fixtures/kitchen-status-plain.json");
        let mut st = crate::bridge::parse_status(plain).unwrap();
        for a in &mut st.agents {
            a.owner = Some(crate::owners::OwnerView {
                name: me().name,
                user_id: me().user_id,
                this_mac: false,
            });
        }
        let cooks: Vec<_> = cooks_of("p", st).collect();
        let accts = [
            acct("claude-default", "This Mac's Claude login", Some(100.0)),
            acct("team", "Team", Some(40.0)),
        ];
        let moved = pick_at(&cooks, &accts, Some(&me()), NOW, None).map(|m| (m.cook, m.to));
        assert_eq!(moved, Some(("iris".to_string(), "team".to_string())));
    }

    #[test]
    fn an_agent_plain_status_shows_paused_on_a_used_up_spend_cap_is_moved() {
        // The installed Kitchen's plain status: paused, no reason, and no plan window used up.
        let plain = r#"{"kitchen_id":"k","agents":[{"name":"iris","backend":"claude","role":"eng","state":"paused","queued":1,"rate_limits":{"seven_day":{"resets_at":1797998400,"used_percentage":40}}},{"name":"ada","backend":"claude","role":"eng","state":"paused","rate_limits":{}}]}"#;
        // The account each runs on, as `hired_on::stamp` fills it in.
        let parse = || {
            let mut st = crate::bridge::parse_status(plain).unwrap();
            st.agents[1].account = Some("team".into());
            st
        };
        let capped = |percent| Listed {
            spend: Some(crate::spend::Spend {
                used_percent: Some(percent),
                as_of: NOW,
            }),
            ..acct("claude-default", "This Mac's Claude login", Some(40.0))
        };
        let read = |accts: &[Listed]| {
            let mut st = parse();
            spend_pauses(&mut st, accts);
            st.agents
                .into_iter()
                .map(|a| (a.name, a.paused))
                .collect::<Vec<_>>()
        };
        let team = acct("team", "Team", Some(5.0));
        assert_eq!(
            read(&[capped(100.0), team.clone()]),
            [
                ("iris".to_string(), Some(SPEND_PAUSE.to_string())),
                ("ada".to_string(), None)
            ]
        );
        // A cap with room left, or a pause that already says why, is left as it is.
        assert_eq!(read(&[capped(99.0), team.clone()])[0].1, None);
        assert!(is_limit_pause(SPEND_PAUSE));
        // And so read, it moves to the account with room.
        let mut st = parse();
        let accts = [capped(100.0), team];
        spend_pauses(&mut st, &accts);
        for a in &mut st.agents {
            a.owner = Some(crate::owners::OwnerView {
                name: me().name,
                user_id: me().user_id,
                this_mac: false,
            });
        }
        let cooks: Vec<_> = cooks_of("p", st).collect();
        let moved = pick_at(&cooks, &accts, Some(&me()), NOW, None).map(|m| (m.cook, m.to));
        assert_eq!(moved, Some(("iris".to_string(), "team".to_string())));
        // The banner's plan reads it the same way, so it doesn't say the agent stays as not running.
        let saved = ["claude-default".to_string(), "team".to_string()].into();
        let mut st = parse();
        for a in &mut st.agents {
            a.owner = Some(crate::owners::OwnerView {
                name: me().name,
                user_id: me().user_id,
                this_mac: false,
            });
        }
        let plan = classify(
            &plan_inputs("p", st, &accts),
            &saved,
            Some(&me()),
            &BTreeSet::new(),
            &BTreeSet::new(),
        );
        let iris = plan.iter().find(|p| p.cook == "iris").unwrap();
        assert_eq!(iris.how, PlanHow::Replaced);
    }

    #[test]
    fn never_moves_an_agent_onto_its_own_login_under_the_other_name() {
        // This Mac's own login is signed in to Personal: one account under two names. The Mac's
        // view has an older, emptier reading than Personal's, as a stale tap could leave it.
        let mut mac = acct("claude-default", "This Mac's Claude login", Some(5.0));
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("personal", "Personal", Some(100.0));
        personal.view.mac_login = true;
        for (from, accts) in [
            ("personal", vec![mac.clone(), personal.clone()]),
            ("claude-default", vec![personal.clone(), mac.clone()]),
        ] {
            let cooks = [cook("iris", Some(from), Some(WINDOW), Some(me()))];
            let from = if from == "claude-default" {
                None
            } else {
                Some(from)
            };
            let cooks = [Cook {
                account: from.map(str::to_string),
                ..cooks[0].clone()
            }];
            assert_eq!(
                pick_at(&cooks, &accts, Some(&me()), NOW, None),
                None,
                "{from:?}"
            );
            // Another account with room still takes it.
            let mut more = accts.clone();
            more.push(acct("team", "Team", Some(10.0)));
            let to = pick_at(&cooks, &more, Some(&me()), NOW, None).map(|m| m.to);
            assert_eq!(to.as_deref(), Some("team"), "{from:?}");
        }
    }

    #[test]
    fn a_running_agent_over_the_threshold_isnt_moved_to_its_own_login() {
        // list_with gives both views of one login the same reading.
        let mut mac = acct("claude-default", "This Mac's Claude login", Some(92.0));
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("personal", "Personal", Some(92.0));
        personal.view.mac_login = true;
        let cooks = [cook("iris", Some("personal"), None, Some(me()))];
        let accts = [personal, mac];
        assert_eq!(pick_at(&cooks, &accts, Some(&me()), NOW, Some(90.0)), None);
        let mut more = accts.to_vec();
        more.push(acct("team", "Team", Some(10.0)));
        let to = pick_at(&cooks, &more, Some(&me()), NOW, Some(90.0)).map(|m| m.to);
        assert_eq!(to.as_deref(), Some("team"));
    }

    #[test]
    fn a_running_agent_isnt_moved_to_its_own_login_when_the_spend_caps_read_differently() {
        let mut mac = acct("claude-default", "This Mac's Claude login", Some(40.0));
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("personal", "Personal", Some(40.0));
        personal.view.mac_login = true;
        personal.spend = Some(crate::spend::Spend {
            used_percent: Some(95.0),
            as_of: NOW,
        });
        let cooks = [cook("iris", Some("personal"), None, Some(me()))];
        let accts = [personal, mac];
        assert_eq!(pick_at(&cooks, &accts, Some(&me()), NOW, Some(90.0)), None);
    }

    #[test]
    fn moves_and_stays_name_this_macs_login_as_settings_shows_it() {
        let mut mac = acct("claude-default", "This Mac's Claude login", Some(100.0));
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("personal", "Personal", Some(100.0));
        personal.view.mac_login = true;
        let accts = [mac, personal, acct("team", "Team", Some(10.0))];
        let cooks = [cook("iris", None, Some(WINDOW), Some(me()))];
        let m = pick_at(&cooks, &accts, Some(&me()), NOW, None).expect("a move");
        assert_eq!(
            (m.from.as_str(), m.from_label.as_str()),
            ("claude-default", "Personal")
        );
        assert_eq!(
            stay(&cooks[0], &accts, StayWhy::Held, None).from_label,
            "Personal"
        );
        // An agent moved onto this Mac's login is named the same way.
        let onto = shown_label(&accts, "claude-default");
        assert_eq!(onto, "Personal");
        // While the saved account reads signed out, Settings shows both cards: their own names.
        let mut lapsed = accts.clone();
        lapsed[1].view.sign_in = Some(SignIn::Out);
        assert_eq!(
            stay(&cooks[0], &lapsed, StayWhy::Held, None).from_label,
            "This Mac's Claude login"
        );
        assert_eq!(shown_label(&lapsed, "personal"), "Personal");
        // A signed-out account also marked as this Mac's login, listed first, never names it.
        let mut stale = acct("old", "Old", None);
        stale.view.mac_login = true;
        stale.view.logged_in = false;
        let mut with_stale = vec![stale];
        with_stale.extend(accts.iter().cloned());
        assert_eq!(shown_label(&with_stale, "claude-default"), "Personal");
        // No saved account named: its own label.
        let mut unnamed = accts.clone();
        unnamed[0].view.same_login_as = Some(String::new());
        assert_eq!(
            shown_label(&unnamed, "claude-default"),
            "This Mac's Claude login"
        );
    }

    #[test]
    fn why_an_agent_stays_doesnt_count_its_own_login_twice() {
        let mut mac = acct("claude-default", "This Mac's Claude login", Some(100.0));
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("personal", "Personal", Some(100.0));
        personal.view.mac_login = true;
        let accts = [personal, mac, acct("team", "Team", Some(99.0))];
        let cooks = [cook("iris", Some("personal"), Some(WINDOW), Some(me()))];
        let full = paused_accounts(&cooks, &accts);
        assert!(full.contains("claude-default"));
        let words = no_room_words(&accts, "personal", &full, 80.0, NOW, &BTreeMap::new());
        assert_eq!(words.len(), 1, "{words:?}");
        assert!(words[0].starts_with("Team"), "{words:?}");
        let words = no_room_words(&accts, "claude-default", &full, 80.0, NOW, &BTreeMap::new());
        assert!(
            !words.iter().any(|w| w.starts_with("Personal")),
            "{words:?}"
        );
    }

    struct Fake {
        held: BTreeSet<(String, String)>,
        /// Accounts whose sign-in has expired.
        expired: BTreeSet<String>,
        /// Accounts whose sign-in check failed.
        unchecked: BTreeSet<String>,
        accts: Vec<Listed>,
        stop_after_read: bool,
        stop: Cell<bool>,
        applied: RefCell<Vec<Move>>,
        logged: RefCell<Vec<String>>,
        stays: RefCell<Vec<Stay>>,
        released: RefCell<Vec<String>>,
        release_fails: bool,
        /// Agents it reports besides its two.
        others: Vec<Cook>,
        move_paused: Option<bool>,
        kept: BTreeSet<(String, String)>,
        /// Why its two agents are paused.
        reason: &'static str,
        /// Its own by default, so tests running at once don't share waits.
        watcher: String,
    }

    impl Mover for Fake {
        fn watcher(&self) -> String {
            self.watcher.clone()
        }
        fn move_paused(&self) -> Option<bool> {
            self.move_paused
        }
        fn kept(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.kept.clone())
        }
        fn log_stay(&self, stay: &Stay) -> Result<()> {
            self.stays.borrow_mut().push(stay.clone());
            Ok(())
        }
        fn release(&self, c: &Cook) -> Result<()> {
            if self.release_fails {
                return Err(failed("kitchen said no"));
            }
            self.released.borrow_mut().push(c.name.clone());
            Ok(())
        }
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
            let mut cooks = vec![
                cook("eng", None, Some(self.reason), Some(me())),
                cook("qa", None, Some(self.reason), Some(me())),
            ];
            cooks.extend(self.others.clone());
            Ok((cooks, self.accts.clone(), Some(me())))
        }
        fn signed_in(&self, to: &AccountView) -> Option<SignIn> {
            let id = &to.account.id;
            Some(if self.expired.contains(id) {
                SignIn::Out
            } else if self.unchecked.contains(id) {
                SignIn::Unchecked
            } else {
                SignIn::In
            })
        }
        fn log_refused(&self, m: &Move, why: SignIn) -> Result<()> {
            self.log(m, &format!("{REFUSED}:{why:?}"))
        }
        fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
            self.applied.borrow_mut().push(m.clone());
            Ok(Applied::Moved(None))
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
            expired: BTreeSet::new(),
            unchecked: BTreeSet::new(),
            accts: vec![
                acct("claude-default", "Main", Some(100.0)),
                acct("w", "Work", Some(5.0)),
            ],
            stop_after_read,
            stop: Cell::new(stopped),
            applied: RefCell::default(),
            logged: RefCell::default(),
            stays: RefCell::default(),
            released: RefCell::default(),
            release_fails: false,
            others: Vec::new(),
            move_paused: Some(true),
            kept: BTreeSet::new(),
            reason: SPEND,
            watcher: {
                static NEXT: std::sync::atomic::AtomicUsize =
                    std::sync::atomic::AtomicUsize::new(0);
                format!(
                    "fake-{}",
                    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                )
            },
        }
    }

    #[test]
    fn the_watcher_lets_an_agent_wait_for_a_limit_that_resets_soon() {
        let resets = |f: &mut Fake, windows: &[(f64, i64)]| {
            let m = f.accts[0].view.meter.as_mut().unwrap();
            m.windows = windows
                .iter()
                .map(|&(used_percent, resets_at)| Window {
                    name: "5h".into(),
                    used_percent,
                    resets_at,
                })
                .collect();
        };
        let paused_on = |reason| Fake {
            reason,
            ..fake(false, false)
        };
        let mut f = paused_on(WINDOW);
        resets(&mut f, &[(100.0, NOW + RESETS_SOON)]);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        let stays: Vec<_> = f
            .stays
            .borrow()
            .iter()
            .map(|s| (s.cook.clone(), s.why.clone()))
            .collect();
        assert_eq!(
            stays,
            ["eng", "qa"].map(|c| (c.to_string(), StayWhy::ResetsSoon(RESETS_SOON)))
        );
        assert_eq!(
            f.stays.borrow()[0].why.words(None, None, false),
            "its limit resets in 15 minutes, so Yoke lets it wait. Press Move paused agents to move it now"
        );
        // The person's press moves it anyway.
        assert!(matches!(
            move_next(&f, NOW, "button").unwrap(),
            Outcome::Moved { .. }
        ));

        // Later than the margin, another full window later still, a full spend cap, or a pause
        // on the spend cap or credit balance, which no window's reset clears: it moves.
        for (reason, windows, spend) in [
            (WINDOW, vec![(100.0, NOW + RESETS_SOON + 1)], None),
            (WINDOW, vec![(100.0, NOW + 60), (100.0, NOW + 7200)], None),
            (WINDOW, vec![(100.0, NOW + 60)], Some(100.0)),
            (SPEND, vec![(100.0, NOW + 60)], None),
            (
                "billing_error: Your credit balance is too low",
                vec![(100.0, NOW + 60)],
                None,
            ),
        ] {
            let mut f = paused_on(reason);
            resets(&mut f, &windows);
            f.accts[0].spend = spend.map(|p| crate::spend::Spend {
                used_percent: Some(p),
                as_of: NOW,
            });
            assert!(
                matches!(move_next(&f, NOW, "auto").unwrap(), Outcome::Moved { .. }),
                "{reason} {windows:?} {spend:?}"
            );
        }
        // Once the limit it waited for has reset, kitchen still holds the pause: the watcher
        // resumes it on its own account rather than moving it, once a wait.
        let later = NOW + RESETS_SOON;
        let waits = |f: &mut Fake| {
            resets(f, &[(100.0, later)]);
            assert_eq!(move_next(f, NOW, "auto").unwrap(), Outcome::Nothing);
            resets(f, &[(99.0, later + 60), (100.0, later)]);
        };
        let released = |cook: &str| Outcome::Released {
            project: "p".into(),
            cook: cook.into(),
        };
        let mut f = paused_on(WINDOW);
        waits(&mut f);
        assert_eq!(move_next(&f, later - 1, "auto").unwrap(), Outcome::Nothing);
        assert_eq!(move_next(&f, later, "auto").unwrap(), released("eng"));
        assert_eq!(move_next(&f, later, "auto").unwrap(), released("qa"));
        assert!(f.applied.borrow().is_empty());
        // Still paused after it, it moves as before.
        assert!(matches!(
            move_next(&f, later, "auto").unwrap(),
            Outcome::Moved { .. }
        ));
        assert_eq!(*f.released.borrow(), ["eng", "qa"]);
        // Each tick runs a pass for this Mac and one for each other Mac. Another Mac's pass, whose
        // agents aren't paused on a limit, leaves this Mac's waits alone.
        let mut here = Fake {
            watcher: String::new(),
            ..paused_on(WINDOW)
        };
        waits(&mut here);
        let studio = Fake {
            watcher: "studio".into(),
            ..paused_on("stopped by the person")
        };
        assert_eq!(move_next(&studio, NOW, "auto").unwrap(), Outcome::Nothing);
        assert_eq!(move_next(&here, later, "auto").unwrap(), released("eng"));
        assert_eq!(move_next(&here, later, "auto").unwrap(), released("qa"));
        assert!(here.applied.borrow().is_empty());
        // A release that fails, or its own account signed out: the next pass moves it.
        for signed_out in [false, true] {
            let mut f = Fake {
                release_fails: !signed_out,
                ..paused_on(WINDOW)
            };
            if signed_out {
                f.expired.insert("claude-default".into());
            }
            waits(&mut f);
            assert_eq!(move_next(&f, later, "auto").unwrap(), Outcome::Nothing);
            assert!(matches!(
                move_next(&f, later, "auto").unwrap(),
                Outcome::Moved { .. }
            ));
            assert!(f.released.borrow().is_empty());
        }
        // One the person moved back is resumed where they put it, and never moved.
        let mut f = paused_on(WINDOW);
        f.held = ["eng", "qa"]
            .map(|n| ("p".to_string(), n.to_string()))
            .into();
        waits(&mut f);
        assert_eq!(move_next(&f, later, "auto").unwrap(), released("eng"));
        assert_eq!(move_next(&f, later, "auto").unwrap(), released("qa"));
        assert_eq!(move_next(&f, later, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        // The person's press moves it, and paused agents left alone stay paused.
        let mut f = paused_on(WINDOW);
        waits(&mut f);
        assert!(matches!(
            move_next(&f, later, "button").unwrap(),
            Outcome::Moved { .. }
        ));
        f.move_paused = Some(false);
        assert_eq!(move_next(&f, later, "auto").unwrap(), Outcome::Nothing);
        assert!(f.released.borrow().is_empty());
    }

    #[test]
    fn what_a_release_couldnt_give_back_is_said_in_the_projects_thread_too() {
        use crate::bridge::tests::Rig;
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        let cook = Cook {
            project: p.id.clone(),
            name: "eng".into(),
            backend: None,
            account: None,
            paused: Some("rate_limit".into()),
            active: None,
            running: false,
            owner: None,
            lead_stays: false,
            kept: false,
            busy: false,
            unsaved_used: None,
        };
        let problem = "Yoke couldn't confirm it sent the message it was on again: check its queue before sending it again.";
        record_release(
            rig.bridge.store(),
            Some(&threads),
            &cook,
            Some(problem.into()),
        );
        let said: Vec<String> = (threads.load(&p.id).unwrap().into_iter())
            .filter_map(|e| match e {
                crate::chat::Event::Sent { text, author, .. } if author.name == "Yoke" => {
                    Some(text)
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            said,
            [format!(
                "eng's limit reset, so Yoke resumed it on the same account. {problem}"
            )]
        );
        let log = move_log(rig.bridge.store()).unwrap();
        assert!(log.contains(problem), "{log}");
        // A release that gave everything back says nothing in the thread.
        record_release(rig.bridge.store(), Some(&threads), &cook, None);
        assert_eq!(threads.load(&p.id).unwrap().len(), 1);
    }

    #[test]
    fn a_released_agent_gets_back_the_ticket_the_release_interrupted() {
        // The pause held t1 and t4; old1 was interrupted earlier, t2 is another agent's.
        let status = |held: &str| {
            format!(
                r#"{{"tickets":[
                {{"id":"old1","full_id":"old1-full","cook":"eng","status":"interrupted","text":"done before"}},
                {{"id":"t1","full_id":"t1-full","cook":"eng","status":"{held}","from":"DROdio","text":"fix the login"}},
                {{"id":"t2","full_id":"t2-full","cook":"qa","status":"{held}","text":"not eng's"}},
                {{"id":"t3","full_id":"t3-full","cook":"eng","status":"queued","text":"next"}},
                {{"id":"t4","full_id":"t4-full","cook":"eng","status":"{held}","text":"and the logout"}}
                ],"reports":[]}}"#
            )
        };
        struct Run {
            calls: Vec<Vec<String>>,
            linked: Vec<(String, String)>,
            out: Result<Option<String>>,
        }
        // `fail` names the call that fails: a verb, `ticket2` for the second ticket, `link`, or
        // `status2` for the read after the release.
        let run = |fail: &str, stop: bool| {
            let calls = RefCell::new(Vec::<Vec<String>>::new());
            let linked = RefCell::new(Vec::new());
            let call = |args: &[&str]| -> Result<String> {
                let mut calls = calls.borrow_mut();
                let released = calls.iter().any(|c| c[0] == "release");
                calls.push(args.iter().map(|a| a.to_string()).collect());
                let nth = calls.iter().filter(|c| c[0] == args[0]).count();
                if fail == args[0] || fail == format!("{}{nth}", args[0]) {
                    return Err(failed("kitchen said no"));
                }
                Ok(match args[0] {
                    "status" => status(if released { "interrupted" } else { "paused" }),
                    "ticket" => format!(r#"{{"ticket":"new{nth}"}}"#),
                    _ => String::new(),
                })
            };
            let link = |original: &str, out: &str| {
                if fail == "link" {
                    return Err(failed("no store"));
                }
                linked.borrow_mut().push((original.into(), out.into()));
                Ok(())
            };
            let out = release_in_place(&call, &|| stop, &link, "eng");
            Run {
                calls: calls.into_inner(),
                linked: linked.into_inner(),
                out,
            }
        };
        let sent = |r: &Run| -> Vec<String> {
            r.calls
                .iter()
                .filter(|c| c[0] == "ticket")
                .map(|c| {
                    assert_eq!(c[2], "eng");
                    c[3].clone()
                })
                .collect()
        };

        let r = run("", false);
        assert_eq!(r.out.as_ref().unwrap(), &None);
        let texts = sent(&r);
        assert_eq!(texts.len(), 2, "{:?}", r.calls);
        assert!(texts[0].contains("t1-full from DROdio."), "{}", texts[0]);
        assert!(texts[0].ends_with("\n\nfix the login"), "{}", texts[0]);
        assert!(texts[1].ends_with("\n\nand the logout"), "{}", texts[1]);
        let at = |verb: &str| r.calls.iter().position(|c| c[0] == verb).unwrap();
        assert!(at("release") < at("ticket"));
        assert_eq!(
            r.linked,
            [
                ("t1".to_string(), r#"{"ticket":"new1"}"#.to_string()),
                ("t4".to_string(), r#"{"ticket":"new2"}"#.to_string())
            ]
        );

        // A release that fails sends nothing.
        let r = run("release", false);
        assert!(r.out.is_err());
        assert!(sent(&r).is_empty());
        // The second send fails: the first is still linked, and only the second is counted.
        let r = run("ticket2", false);
        let problem = r.out.unwrap().unwrap();
        assert_eq!(r.linked.len(), 1);
        assert_eq!(
            problem,
            "Yoke couldn't confirm it sent the message it was on again: check its queue before sending it again."
        );
        // Stop sends nothing after the release.
        let r = run("", true);
        assert!(sent(&r).is_empty());
        let problem = r.out.unwrap().unwrap();
        assert_eq!(
            problem,
            "Stop was on, so Yoke didn't send it 2 messages it was on again: send them again."
        );
        // Sent but not linked, or not readable after the release: it stays released and says so.
        let problem = run("link", false).out.unwrap().unwrap();
        assert!(
            problem.starts_with("Yoke sent 2 messages it was on again,"),
            "{problem}"
        );
        let r = run("status2", false);
        assert!(sent(&r).is_empty());
        assert!(r.out.unwrap().unwrap().contains("check its queue"));
    }

    #[test]
    fn an_agent_kept_paused_never_moves() {
        let mut f = fake(false, false);
        f.kept = [("p".to_string(), "eng".to_string())].into();
        let Outcome::Moved { moved } = move_next(&f, NOW, "auto").unwrap() else {
            panic!("the agent not kept paused didn't move");
        };
        assert_eq!(moved.cook, "qa");
        f.kept.insert(("p".to_string(), "qa".to_string()));
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert_eq!(move_next(&f, NOW, "button").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().iter().all(|m| m.cook != "eng"));
        // Kept on purpose: no hourly line about why it stays.
        assert!(f.stays.borrow().is_empty(), "{:?}", f.stays.borrow());
    }

    #[test]
    fn with_moving_paused_agents_off_the_watcher_moves_none() {
        let mut f = fake(false, false);
        f.move_paused = Some(false);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        assert!(f.logged.borrow().is_empty());
        assert!(f.stays.borrow().is_empty(), "{:?}", f.stays.borrow());
        // The person's own press of Move paused agents still moves them.
        assert!(matches!(
            move_next(&f, NOW, "button").unwrap(),
            Outcome::Moved { .. }
        ));
    }

    #[test]
    fn with_no_saved_choice_the_watcher_moves_paused_agents_once_a_second_login_is_signed_in() {
        // Two logins and no choice in Settings: the paused agent moves with no press.
        let mut f = fake(false, false);
        f.move_paused = None;
        let Outcome::Moved { moved } = move_next(&f, NOW, "auto").unwrap() else {
            panic!("a paused agent didn't move by default");
        };
        assert_eq!((moved.cook.as_str(), moved.to.as_str()), ("eng", "w"));
        // An agent the person keeps paused still stays.
        let mut f = fake(false, false);
        f.move_paused = None;
        f.kept = [("p", "eng"), ("p", "qa")]
            .map(|(p, c)| (p.to_string(), c.to_string()))
            .into();
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        // The person's own Off wins over the default.
        let mut f = fake(false, false);
        f.move_paused = Some(false);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        // One login: nothing changes, and no line says it stayed for want of the setting.
        let mut f = fake(false, false);
        f.move_paused = None;
        f.accts.truncate(1);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        assert!(f.stays.borrow().is_empty(), "{:?}", f.stays.borrow());
        // An expired source still names its email, but only the destination is a working login.
        let mut f = fake(false, false);
        f.move_paused = None;
        f.expired.insert("claude-default".into());
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        // Nor does that login under two names, both sharing expired cards, count as two.
        let mut f = fake(false, false);
        f.move_paused = None;
        let mut again = acct("again", "Again", Some(5.0));
        again.view.duplicate_of = Some("Older".into());
        let mut old = acct("old", "Old", None);
        old.view.duplicate_of = Some("Older".into());
        old.view.mac_login = true;
        f.accts[0].view.same_login_as = Some("Old".into());
        f.accts = vec![f.accts[0].clone(), acct("older", "Older", None), old, again];
        f.expired = ["older", "old"].map(String::from).into();
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        // Nor does an expired or unchecked card whose label a second name for that login shares.
        for unchecked in [false, true] {
            let mut f = fake(false, false);
            f.move_paused = None;
            let mut again = acct("again", "Work", Some(5.0));
            again.view.duplicate_of = Some("Main".into());
            f.accts.push(again);
            let failed = if unchecked {
                &mut f.unchecked
            } else {
                &mut f.expired
            };
            failed.insert("w".into());
            assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
            assert!(f.stays.borrow().is_empty(), "{:?}", f.stays.borrow());
        }
        // A config saved before the choice was kept, with Off or nothing in it, is unchosen.
        let old: crate::store::Config = serde_json::from_str("{}").unwrap();
        assert_eq!(old.move_paused, None);
        let on: crate::store::Config = serde_json::from_str(r#"{"move_paused":true}"#).unwrap();
        assert_eq!(on.move_paused, Some(true));
    }

    #[test]
    fn a_second_name_for_one_login_or_a_signed_out_one_doesnt_turn_moves_on() {
        let main = view("claude-default", "Main", Some(100.0));
        let mut twin = view("personal", "Personal", Some(100.0));
        twin.duplicate_of = Some("Main".into());
        assert!(!moves_paused_with(None, [&main, &twin]));
        let mut out = view("w", "Work", Some(5.0));
        out.logged_in = false;
        assert!(!moves_paused_with(None, [&main, &out]));
        let mut ended = view("w", "Work", Some(5.0));
        ended.sign_in = Some(SignIn::Out);
        assert!(!moves_paused_with(None, [&main, &ended]));
        let mut codex = view("c", "Codex", None);
        codex.account.provider = "codex".into();
        assert!(!moves_paused_with(None, [&main, &codex]));
        let work = view("w", "Work", Some(5.0));
        assert!(moves_paused_with(None, [&main, &work]));
        // A signed-out card doesn't stand for the same login saved again and signed in.
        let mut dead = view("old", "Old", None);
        dead.logged_in = false;
        let mut again = view("again", "Again", Some(5.0));
        again.duplicate_of = Some("Old".into());
        assert!(moves_paused_with(None, [&main, &dead, &again]));
        // Nor for this Mac's own login, when that is the same one and signed in.
        let mut mac = view("claude-default", "This Mac's Claude login", None);
        mac.same_login_as = Some("Old".into());
        dead.mac_login = true;
        assert!(moves_paused_with(None, [&mac, &dead, &work]));
        // This Mac's login and the same one saved again share the expired card: one login.
        assert!(!moves_paused_with(None, [&mac, &dead, &again]));
        assert!(moves_paused_with(None, [&mac, &dead, &again, &work]));
        // As they do when that card is itself the second for the login.
        let mut older = view("older", "Older", None);
        older.logged_in = false;
        dead.duplicate_of = Some("Older".into());
        again.duplicate_of = Some("Older".into());
        assert!(!moves_paused_with(None, [&mac, &older, &dead, &again]));
        dead.duplicate_of = None;
        dead.logged_in = true;
        assert!(!moves_paused_with(None, [&mac, &dead]));
        // A failed card doesn't stand for another login's card that has its label, in any order.
        for sign_in in [SignIn::Out, SignIn::Unchecked] {
            let mut failed = view("w", "Work", None);
            (failed.logged_in, failed.sign_in) = (false, Some(sign_in));
            let mut same = view("again", "Work", Some(5.0));
            same.duplicate_of = Some("Main".into());
            assert!(!moves_paused_with(None, [&main, &failed, &same]));
            assert!(!moves_paused_with(None, [&failed, &main, &same]));
            assert!(!moves_paused_with(None, [&main, &same, &failed]));
            // Nor when this Mac's own login is the one signed in to that card.
            same.mac_login = true;
            mac.same_login_as = Some("Work".into());
            assert!(!moves_paused_with(None, [&mac, &main, &failed, &same]));
            assert!(!moves_paused_with(None, [&mac, &main, &same, &failed]));
        }
        assert!(!moves_paused_with(Some(false), [&main, &work]));
        assert!(moves_paused_with(Some(true), [&main]));
    }

    #[test]
    fn an_agent_kept_paused_is_saved_and_let_go() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert!(kept_agents(&store).unwrap().is_empty());
        assert!(set_kept(&store, "p", "eng", true).unwrap());
        assert!(set_kept(&store, "p", "eng", true).unwrap());
        assert_eq!(
            kept_agents(&store).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        let state = move_state(&store, 90, false, NOW).unwrap();
        assert!(!state.move_paused);
        assert_eq!(
            state.kept,
            [KeptAgent {
                project: "p".into(),
                cook: "eng".into()
            }]
        );
        assert!(!set_kept(&store, "p", "eng", false).unwrap());
        assert!(kept_agents(&store).unwrap().is_empty());
    }

    #[test]
    fn the_watcher_says_why_each_paused_agent_stays_where_it_is() {
        let why = |f: &Fake, how: &str| -> Vec<(String, String)> {
            move_next(f, NOW, how).unwrap();
            let words = |s: &Stay| (s.cook.clone(), s.why.words(None, None, false));
            f.stays.borrow().iter().map(words).collect()
        };
        // Work takes eng; qa only waits for its turn.
        assert_eq!(why(&fake(false, false), "auto"), []);
        // Eng is on hold, whether or not another agent moves.
        let mut f = fake(false, false);
        f.held.insert(("p".into(), "eng".into()));
        assert_eq!(why(&f, "auto").len(), 1);
        assert_eq!(f.stays.borrow()[0].why, StayWhy::Held);
        assert_eq!(f.stays.borrow()[0].from_label, "Main");
        // No account has room: each one's reason, for both agents.
        let mut f = fake(false, false);
        f.accts = vec![
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(92.0)),
            acct("s", "Spare", None),
            acct("t", "Team", Some(5.0)),
            acct("o", "Old", Some(5.0)),
        ];
        f.expired.insert("s".into());
        f.unchecked.insert("t".into());
        f.accts[4].view.logged_in = false;
        let said = "no other account can take it: Work is 92% used, and Yoke needs it under 80%; \
                    Spare's sign-in has expired; Yoke couldn't check Team's sign-in; Old isn't signed in";
        assert_eq!(
            why(&f, "auto"),
            [("eng".into(), said.into()), ("qa".into(), said.into())]
        );
        // An agent that could never move says so, even while another moves.
        let mut f = fake(false, false);
        let sam = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        f.others = vec![
            Cook {
                backend: Some("codex".into()),
                ..cook("cx", None, Some(SPEND), Some(me()))
            },
            cook("sams", None, Some(SPEND), Some(sam.clone())),
            cook("new", Some("elsewhere"), Some(SPEND), Some(me())),
            Cook {
                lead_stays: true,
                ..cook("sous", None, Some(SPEND), Some(me()))
            },
            Cook {
                lead_stays: true,
                ..cook("sous", None, Some(SPEND), Some(sam))
            },
            cook("busy", None, None, Some(me())),
        ];
        why(&f, "auto");
        assert_eq!(f.applied.borrow()[0].cook, "eng");
        let keys: Vec<_> = f
            .stays
            .borrow()
            .iter()
            .map(|s| (s.cook.clone(), s.why.key()))
            .collect();
        assert_eq!(
            keys,
            [
                ("cx", "runtime"),
                ("sams", "not_yours"),
                ("new", "unsaved"),
                ("sous", "lead"),
                ("sous", "not_yours")
            ]
            .map(|(c, k)| (c.to_string(), k))
        );
        // The button's press answers the person itself, and Stop logs nothing.
        f.stays.borrow_mut().clear();
        assert_eq!(why(&f, "button"), []);
        assert_eq!(why(&fake(true, false), "auto"), []);
    }

    /// Agents a watcher pass reads with the switch threshold at 90%, and what it logged.
    struct Watched {
        cooks: Vec<Cook>,
        accts: Vec<Listed>,
        held: BTreeSet<(String, String)>,
        settling: BTreeSet<(String, String)>,
        full: BTreeMap<String, i64>,
        stays: RefCell<Vec<Stay>>,
        moved: RefCell<Vec<String>>,
    }

    impl Mover for Watched {
        fn full_until(&self) -> Result<BTreeMap<String, i64>> {
            Ok(self.full.clone())
        }
        fn stopped(&self) -> bool {
            false
        }
        fn watcher(&self) -> String {
            "watched".into()
        }
        fn held(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.held.clone())
        }
        fn just_moved(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.settling.clone())
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            Ok((self.cooks.clone(), self.accts.clone(), Some(me())))
        }
        fn switch_at(&self) -> Option<f64> {
            Some(90.0)
        }
        fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
            self.moved.borrow_mut().push(m.cook.clone());
            Ok(Applied::Moved(None))
        }
        fn log(&self, _: &Move, _: &str) -> Result<()> {
            Ok(())
        }
        fn log_stay(&self, stay: &Stay) -> Result<()> {
            self.stays.borrow_mut().push(stay.clone());
            Ok(())
        }
    }

    #[test]
    fn the_watcher_says_why_a_running_agent_past_the_threshold_stays() {
        let runs = |name: &str| cook(name, None, None, Some(me()));
        let watched = |cooks: Vec<Cook>, spare: f64| Watched {
            cooks,
            accts: vec![
                acct("claude-default", "Main", Some(95.0)),
                acct("w", "Work", Some(spare)),
            ],
            held: [("p".to_string(), "held".to_string())].into(),
            settling: [("p".to_string(), "new".to_string())].into(),
            full: BTreeMap::new(),
            stays: RefCell::default(),
            moved: RefCell::default(),
        };
        let said = |f: &Watched, how: &str| -> Vec<(String, &'static str, Option<u8>)> {
            f.stays.borrow_mut().clear();
            move_next(f, NOW, how).unwrap();
            let line = |s: &Stay| (s.cook.clone(), s.why.key(), s.at_percent);
            f.stays.borrow().iter().map(line).collect()
        };
        let sam = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        let elsewhere = |name: &str, used: Option<f64>| Cook {
            unsaved_used: used,
            ..cook(name, Some("elsewhere"), None, Some(me()))
        };
        let stuck = vec![
            cook("sams", None, None, Some(sam)),
            cook("nobodys", None, None, None),
            elsewhere("unsaved", Some(97.6)),
            runs("held"),
            // Nothing to say: below the threshold, not read, just moved, not running, or only
            // waiting for its turn to end.
            elsewhere("roomy", Some(20.0)),
            elsewhere("unread", None),
            cook("low", Some("w"), None, Some(me())),
            runs("new"),
            Cook {
                running: false,
                ..runs("stopped")
            },
            Cook {
                busy: true,
                ..runs("busy")
            },
        ];
        let want = [
            ("sams", "not_yours", 95),
            ("nobodys", "not_yours", 95),
            ("unsaved", "unsaved", 97),
            ("held", "held", 95),
        ]
        .map(|(c, why, p)| (c.to_string(), why, Some(p)));
        let f = watched(stuck.clone(), 5.0);
        assert_eq!(said(&f, "auto"), want);
        assert!(f.moved.borrow().is_empty());
        // The same while another agent moves, which itself gets no line.
        let f = watched([stuck, vec![runs("eng")]].concat(), 5.0);
        assert_eq!(said(&f, "auto"), want);
        assert_eq!(*f.moved.borrow(), ["eng"]);
        // The button moves only paused agents, so it says nothing of these.
        assert_eq!(said(&f, "button"), []);

        // No account has room, whether or not it is busy.
        let busy = Cook {
            busy: true,
            ..runs("busy")
        };
        let f = watched(vec![runs("eng"), busy], 85.0);
        assert_eq!(
            said(&f, "auto"),
            ["eng", "busy"].map(|c| (c.to_string(), "no_room", Some(95)))
        );
        assert_eq!(
            f.stays.borrow()[0].why.words(None, None, true),
            "no other account can take it: Work is 85% used, and Yoke needs it under 80%"
        );
        // One still working on another Mac isn't waiting for a reset.
        let there = StayWhy::CantSwitch("box".into());
        let keeps =
            "an agent on box keeps its account, as its conversation can't follow it to another one";
        assert_eq!(there.words(None, None, true), keeps);
        assert_eq!(
            there.words(None, None, false),
            format!("{keeps}. It waits there for its limit to reset")
        );
    }

    #[test]
    fn a_running_agent_whose_only_other_account_is_the_same_login_gets_its_line() {
        let mut copy = acct("copy", "Copy", None);
        copy.view.duplicate_of = Some("Main".into());
        let mut f = Watched {
            cooks: vec![cook("eng", None, None, Some(me()))],
            accts: vec![acct("claude-default", "Main", Some(95.0)), copy],
            held: BTreeSet::new(),
            settling: BTreeSet::new(),
            full: BTreeMap::new(),
            stays: RefCell::default(),
            moved: RefCell::default(),
        };
        let said = |f: &Watched| -> Vec<(Option<u8>, String)> {
            f.stays.borrow_mut().clear();
            move_next(f, NOW, "auto").unwrap();
            let line = |s: &Stay| (s.at_percent, s.why.words(None, None, true));
            f.stays.borrow().iter().map(line).collect()
        };
        let same = "no other account can take it: Copy is the same login as Main";
        assert_eq!(said(&f), [(Some(95), same.to_string())]);
        assert!(f.moved.borrow().is_empty());
        // Paused there, it stays for the same reason.
        f.cooks[0].paused = Some(WINDOW.into());
        assert_eq!(said(&f), [(None, same.to_string())]);
    }

    #[test]
    fn a_running_agent_gets_no_line_for_a_limit_only_remembered_of_its_login() {
        // The login refused an agent on its old account's limit; it now runs on another, at 9%.
        let f = Watched {
            cooks: vec![cook("nobodys", None, None, None)],
            accts: vec![acct("claude-default", "Main", Some(9.0))],
            held: BTreeSet::new(),
            settling: BTreeSet::new(),
            full: [("claude-default".to_string(), NOW + 86_400)].into(),
            stays: RefCell::default(),
            moved: RefCell::default(),
        };
        move_next(&f, NOW, "auto").unwrap();
        assert_eq!(*f.stays.borrow(), []);
    }

    #[test]
    fn a_running_agents_line_is_written_hourly_and_says_how_full_its_account_is() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log_move(&store, &eng_to_work(), "undo", NOW).unwrap();
        let running = Stay {
            project: "p".into(),
            cook: "eng".into(),
            from: "claude-default".into(),
            from_label: "Main".into(),
            why: StayWhy::Held,
            at_percent: Some(95),
        };
        let mut logged = BTreeMap::new();
        let mut lines = |s: &Stay, at: i64| {
            log_stay(&store, s, at, &mut logged).unwrap();
            let text = move_log(&store).unwrap();
            let last = serde_json::from_str::<serde_json::Value>(text.lines().last().unwrap());
            (text.lines().count(), last.unwrap())
        };
        let (count, line) = lines(&running, NOW + 60);
        assert_eq!(count, 2);
        // Move paused agents wouldn't move it, so the line doesn't offer that.
        assert_eq!(
            line,
            serde_json::json!({
                "at": NOW + 60, "how": "refused", "project": "p", "cook": "eng",
                "from": "claude-default", "from_label": "Main", "why": "held", "at_percent": 95,
                "held_since": NOW, "held_by": "undo",
                "outcome": "eng stayed on Main, which is 95% used: you moved it back, so Yoke leaves it there.",
            })
        );
        // A fuller account is no new reason; the pause that follows is.
        let fuller = Stay {
            at_percent: Some(97),
            ..running.clone()
        };
        assert_eq!(lines(&fuller, NOW + 120).0, 2);
        let paused = Stay {
            at_percent: None,
            ..running.clone()
        };
        assert_eq!(lines(&paused, NOW + 180).0, 3);
        assert_eq!(lines(&running, NOW + 60 + 3600).0, 4);

        // One whose move didn't start is told only when Yoke tries again.
        let api = Move {
            cook: "api".into(),
            ..eng_to_work()
        };
        log_failed(&store, &api, &failed("busy"), None, NOW).unwrap();
        let retrying = Stay {
            cook: "api".into(),
            ..running
        };
        assert_eq!(
            lines(&retrying, NOW + 60 * 20).1["outcome"],
            "api stayed on Main, which is 95% used: its last move didn't start. Yoke tries again on its own in 40 minutes."
        );
    }

    #[test]
    fn a_running_agent_on_an_account_yoke_hasnt_saved_is_read_with_how_full_that_is() {
        use crate::bridge::tests::Rig;
        let resets = now_secs() + 3600;
        let rig = Rig::with_status(&format!(
            r#"{{"agents":[{{"name":"eng","role":"eng","state":"busy","account":"elsewhere","rate_limits":{{"five_hour":{{"used_percentage":96,"resets_at":{resets}}}}}}},{{"name":"qa","role":"eng","state":"idle"}}]}}"#
        ));
        rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let stop = crate::stop::Stop::load(rig.bridge.store().dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let (cooks, _, _) = live.read().unwrap();
        let used = |name: &str| cooks.iter().find(|c| c.name == name).unwrap().unsaved_used;
        assert_eq!((used("eng"), used("qa")), (Some(96.0), None));
    }

    #[test]
    fn an_account_is_as_full_as_the_fuller_of_its_window_and_its_spend_cap() {
        let account = |used: Option<f64>, spend: Option<f64>| {
            let mut a = acct("w", "Work", used);
            a.spend = spend.map(|p| crate::spend::Spend {
                used_percent: Some(p),
                as_of: NOW,
            });
            a
        };
        let full = BTreeSet::new();
        let takes = |used, spend| no_room(&account(used, spend), &full, 80.0, NOW).is_none();
        assert!(takes(Some(5.0), Some(5.0)) && takes(None, Some(5.0)) && takes(None, None));
        assert!(!takes(Some(5.0), Some(95.0)) && !takes(Some(95.0), Some(5.0)));
        assert!(!takes(None, Some(80.0)));
    }

    #[test]
    fn a_paused_lead_stays_unless_an_earlier_switch_is_under_way() {
        let stays = |role: &str, paused: &str, cutover: serde_json::Value| {
            let agent = serde_json::json!({
                "name": "sous", "role": role, "state": "paused", "paused": paused, "lead_cutover": cutover,
            });
            let status = serde_json::json!({ "agents": [agent] }).to_string();
            lead_stays(&crate::bridge::parse_status(&status).unwrap().agents[0])
        };
        let can = |moving: bool| serde_json::json!({"account": null, "moving": moving});
        assert!(stays("sous", SPEND, serde_json::Value::Null));
        assert!(stays("sous", SPEND, can(false)));
        assert!(!stays("sous", SPEND, can(true)));
        assert!(!stays(
            "sous",
            "exceed context limit",
            serde_json::Value::Null
        ));
        assert!(!stays("eng", SPEND, serde_json::Value::Null));
    }

    #[test]
    fn a_stays_line_names_the_hold_is_written_hourly_and_changes_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        let qa = Move {
            cook: "qa".into(),
            ..m.clone()
        };
        log_move(&store, &qa, "auto", NOW - 9).unwrap();
        log_move(&store, &m, "failed", NOW).unwrap();
        let before = move_state(&store, 90, true, NOW).unwrap();
        let held = Stay {
            project: "p".into(),
            cook: "eng".into(),
            from: "claude-default".into(),
            from_label: "Main".into(),
            why: StayWhy::Held,
            at_percent: None,
        };
        let mut logged = BTreeMap::new();
        let mut lines = |s: &Stay, at: i64| {
            log_stay(&store, s, at, &mut logged).unwrap();
            let text = move_log(&store).unwrap();
            let last = serde_json::from_str::<serde_json::Value>(text.lines().last().unwrap());
            (text.lines().count(), last.unwrap())
        };
        let (count, line) = lines(&held, NOW + 60);
        assert_eq!(count, 3);
        assert_eq!(
            line,
            serde_json::json!({
                "at": NOW + 60, "how": "refused", "project": "p", "cook": "eng",
                "from": "claude-default", "from_label": "Main", "why": "held",
                "held_since": NOW, "held_by": "failed",
                "outcome": "eng stayed paused on Main: its last move failed. Press Move paused agents to move it.",
            })
        );
        // Again within the hour only for another agent or another reason.
        assert_eq!(lines(&held, NOW + 120).0, 3);
        let room = Stay {
            why: StayWhy::NoRoom(vec![]),
            ..held.clone()
        };
        assert_eq!(lines(&room, NOW + 120).0, 4);
        assert_eq!(lines(&held, NOW + 60 + 3600).0, 5);
        // The hold, the last move and what the banner says are as they were.
        assert_eq!(move_state(&store, 90, true, NOW).unwrap(), before);

        // A move that didn't start says when the watcher tries again.
        let api = Move {
            cook: "api".into(),
            ..m.clone()
        };
        log_failed(&store, &api, &failed("busy"), Some("api-moved"), NOW).unwrap();
        let retrying = Stay {
            cook: "api".into(),
            ..held.clone()
        };
        let (_, line) = lines(&retrying, NOW + 60 * 20);
        assert_eq!(
            line["outcome"],
            "api stayed paused on Main: its last move didn't start. Yoke tries again on its own in 40 minutes, or press Move paused agents to move it now."
        );
        assert_eq!(line["held_by"], "failed");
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
    fn never_moves_an_agent_onto_an_account_whose_sign_in_has_expired() {
        // Work has the most room but its login expired: the move says so and goes to Spare.
        let mut f = fake(false, false);
        f.expired.insert("w".into());
        f.accts.push(acct("s", "Spare", Some(40.0)));
        let out = move_next(&f, NOW, "auto").unwrap();
        assert!(matches!(out, Outcome::Moved { moved } if moved.to == "s"));
        assert_eq!(
            *f.logged.borrow(),
            ["refused:Out eng Main->Work", "auto eng Main->Spare"]
        );
        // With no other account, nothing moves and the refusal is the only line.
        let mut f = fake(false, false);
        f.expired.insert("w".into());
        assert_eq!(move_next(&f, NOW, "button").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
        assert_eq!(*f.logged.borrow(), ["refused:Out eng Main->Work"]);
    }

    #[test]
    fn never_moves_an_agent_onto_an_account_whose_sign_in_couldnt_be_checked() {
        // A check that timed out, didn't start or said something unrecognized proves nothing.
        let mut f = fake(false, false);
        f.unchecked.insert("w".into());
        f.accts.push(acct("s", "Spare", Some(40.0)));
        let out = move_next(&f, NOW, "auto").unwrap();
        assert!(matches!(out, Outcome::Moved { moved } if moved.to == "s"));
        assert_eq!(
            *f.logged.borrow(),
            ["refused:Unchecked eng Main->Work", "auto eng Main->Spare"]
        );
        let mut f = fake(false, false);
        f.unchecked.insert("w".into());
        assert_eq!(move_next(&f, NOW, "button").unwrap(), Outcome::Nothing);
        assert!(f.applied.borrow().is_empty());
    }

    #[test]
    fn a_refusal_says_why_and_leaves_the_last_move_and_held_agents_alone() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        log_move(&store, &m, "auto", NOW).unwrap();
        let qa = Move {
            cook: "qa".into(),
            ..m.clone()
        };
        log_move_detail(&store, &qa, "failed", NOW + 1, Some("Check the handover.")).unwrap();
        log_move(&store, &qa, REFUSED, NOW + 2).unwrap();
        let text = move_log(&store).unwrap();
        let line: serde_json::Value = serde_json::from_str(text.lines().last().unwrap()).unwrap();
        assert_eq!(
            line["outcome"],
            format!(
                "qa stayed on {}: {}'s Claude sign-in has expired. Sign in to it again in Settings → Accounts.",
                m.from_label, m.to_label
            )
        );
        log_move_detail(&store, &qa, REFUSED, NOW + 2, Some(UNCHECKED)).unwrap();
        let text = move_log(&store).unwrap();
        let line: serde_json::Value = serde_json::from_str(text.lines().last().unwrap()).unwrap();
        assert_eq!(
            line["outcome"],
            format!(
                "qa stayed on {}: Yoke couldn't check {}'s Claude sign-in. It tries again in a minute.",
                m.from_label, m.to_label
            )
        );
        assert_eq!(last_move(&store).unwrap().map(|l| l.moved), Some(m.clone()));
        assert!(held_agents(&store, NOW)
            .unwrap()
            .contains(&(m.project.clone(), "qa".to_string())));
        assert_eq!(handoff_failures(&store).unwrap().len(), 1);
        // A refusal for the lead leaves its pending account change pending.
        let lead = Move {
            cook: "sous".into(),
            ..m.clone()
        };
        log_move(&store, &lead, LEAD_PENDING, NOW + 3).unwrap();
        log_move(&store, &lead, REFUSED, NOW + 4).unwrap();
        assert!(pending_leads(&move_log(&store).unwrap()).contains_key(&m.project));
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
    fn a_working_agent_keeps_its_active_ticket_in_the_threshold_plan() {
        let accts = [
            acct("claude-default", "Main", Some(92.0)),
            acct("w", "Work", Some(40.0)),
        ];
        let busy = Cook {
            active: Some("t1".into()),
            ..cook("busy", None, None, Some(me()))
        };
        let pick = |cooks: &[Cook]| pick_at(cooks, &accts, Some(&me()), NOW, Some(90.0));
        let moved = pick(std::slice::from_ref(&busy)).expect("busy cook at the threshold");
        assert_eq!(moved.cook, "busy");
        assert_eq!(moved.active.as_deref(), Some("t1"));
        assert!(pick(&[Cook {
            running: false,
            ..busy.clone()
        }])
        .is_none());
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
        applied: RefCell<Vec<Move>>,
    }

    impl Mover for Running {
        fn stopped(&self) -> bool {
            false
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            Ok((
                vec![Cook {
                    active: Some("t1".into()),
                    ..cook("eng", None, None, Some(me()))
                }],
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
        fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
            self.applied.borrow_mut().push(m.clone());
            Ok(Applied::Moved(None))
        }
        fn log(&self, _: &Move, _: &str) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn only_the_watcher_moves_running_agents_and_only_while_the_threshold_is_on() {
        let on = Running {
            switch_at: Some(90.0),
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
        assert_eq!(on.applied.borrow()[0].active.as_deref(), Some("t1"));
        let off = Running {
            switch_at: None,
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
        assert!(
            log.contains("\"outcome\":\"eng's move from Main didn't finish\""),
            "{log}"
        );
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
        assert!(held_agents(&store, NOW).unwrap().is_empty());
        let back = Move {
            from: m.to.clone(),
            to: m.from.clone(),
            ..m.clone()
        };
        log_move(&store, &back, "undo", NOW + 1).unwrap();
        assert_eq!(
            held_agents(&store, NOW).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        log_move(&store, &m, "button", NOW + 2).unwrap();
        assert!(held_agents(&store, NOW).unwrap().is_empty());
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
        fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
            self.applied.borrow_mut().push(m.clone());
            Ok(Applied::Moved(None))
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
    fn a_lead_its_kitchen_could_cut_over_is_left_running_on_its_account() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;

        let status = r#"{"agents":[{"name":"sous","role":"sous","state":"busy","lead_cutover":{"account":"work","moving":false}}]}"#;
        let rig = Rig::with_status(status);
        rig.kitchen_cases("  move) case \" $* \" in *\" --help \"*) echo ' --account ACCOUNT --cutover' ;; *) exit 1 ;; esac ;;");
        let store = rig.bridge.store();
        let project = rig.project(LOCAL, "chef", "/work/chef").id;
        let owner = crate::owners::current(&rig.bridge).unwrap();
        crate::owners::hired(store, &project, "sous", Some(owner)).unwrap();
        crate::hired_on::hired(store, &project, "sous", Some("work")).unwrap();
        let stop = crate::stop::Stop::load(store.dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let m = Move {
            project: project.clone(),
            cook: "sous".into(),
            from: "work".into(),
            from_label: "Work".into(),
            to: "claude-default".into(),
            to_label: "This Mac".into(),
            active: None,
            renamed: None,
            at_percent: Some(90),
        };

        for how in ["auto", "button", "undo"] {
            assert!(live.apply(&m, how).is_err(), "{how}");
        }
        let calls = rig.calls();
        assert!(
            !calls
                .iter()
                .any(|c| matches!(c[0].as_str(), "move" | "hire" | "clock-out" | "release")),
            "{calls:?}"
        );
        assert!(pending_leads(&move_log(store).unwrap()).is_empty());
    }

    #[test]
    fn a_lead_change_an_earlier_yoke_asked_for_settles_on_the_effective_account() {
        use crate::bridge::LeadCutover;

        let dir = tempfile::tempdir().unwrap();
        let store = &Store::new(dir.path().to_path_buf());
        let m = Move {
            project: "p".into(),
            cook: "sous".into(),
            from: "work".into(),
            from_label: "Work".into(),
            to: "claude-default".into(),
            to_label: "This Mac".into(),
            active: None,
            renamed: None,
            at_percent: Some(90),
        };
        log_move(store, &m, LEAD_PENDING, NOW).unwrap();
        let pending = pending_leads(&move_log(store).unwrap());
        let (request, how) = &pending["p"];
        assert_eq!(request.moved, m);
        assert_eq!(*how, "auto");
        assert!(last_move(store).unwrap().is_none());
        let mut lead = LeadCutover {
            account: Some("work".into()),
            moving: false,
        };
        finish_lead(store, request, how, Some(Some(&lead)), request.at + 1).unwrap();
        assert!(pending_leads(&move_log(store).unwrap()).contains_key("p"));
        lead.moving = true;
        let expiry = request.at + 2 * WATCH_EVERY.as_secs() as i64;
        finish_lead(store, request, how, Some(Some(&lead)), expiry).unwrap();
        assert!(last_move(store).unwrap().is_none());
        let lead = LeadCutover {
            account: None,
            moving: false,
        };
        finish_lead(store, request, how, Some(Some(&lead)), expiry + 1).unwrap();
        assert_eq!(last_move(store).unwrap().unwrap().moved, m);
        assert!(pending_leads(&move_log(store).unwrap()).is_empty());
        log_move(store, &m, LEAD_UNDO_PENDING, NOW + 2).unwrap();
        assert!(last_move(store).unwrap().is_none());
        let pending = pending_leads(&move_log(store).unwrap());
        let (request, how) = &pending["p"];
        let expiry = request.at + 2 * WATCH_EVERY.as_secs() as i64;
        finish_lead(store, request, how, None, expiry).unwrap();
        assert!(pending_leads(&move_log(store).unwrap()).contains_key("p"));
        finish_lead(store, request, how, Some(None), expiry).unwrap();
        assert!(pending_leads(&move_log(store).unwrap()).is_empty());
        assert_eq!(handoff_failures(store).unwrap().len(), 1);
    }

    #[test]
    fn an_agent_just_moved_stays_put_for_half_an_hour_unless_it_pauses_on_a_limit() {
        let line = |how: &str, at: i64, renamed: &str| {
            format!(
                r#"{{"at":{at},"how":"{how}","project":"p","cook":"atlas","renamed":"{renamed}"}}"#
            )
        };
        let log = [
            line("auto", NOW - 60, "atlas-moved"),
            line("failed", NOW - 60, "x"),
            line("button", NOW - SETTLE_SECS, "old"),
        ]
        .join("\n");
        // Its replacement, under its new name; a failed or older move holds nothing here.
        assert_eq!(
            just_moved(&log, NOW).unwrap(),
            [("p".to_string(), "atlas-moved".to_string())].into()
        );
        /// [`Running`], whose agent a move just landed on; `paused`: it has since hit its limit.
        struct JustMoved(Running, bool);
        impl Mover for JustMoved {
            fn stopped(&self) -> bool {
                false
            }
            fn just_moved(&self) -> Result<BTreeSet<(String, String)>> {
                Ok([("p".to_string(), "eng".to_string())].into())
            }
            fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
                let (mut cooks, accts, me) = self.0.read()?;
                if self.1 {
                    cooks[0].paused = Some(SPEND.into());
                }
                Ok((cooks, accts, me))
            }
            fn switch_at(&self) -> Option<f64> {
                self.0.switch_at()
            }
            fn apply(&self, m: &Move, how: &str) -> Result<Applied> {
                self.0.apply(m, how)
            }
            fn log(&self, m: &Move, how: &str) -> Result<()> {
                self.0.log(m, how)
            }
        }
        let running = || Running {
            switch_at: Some(90.0),
            applied: RefCell::default(),
        };
        // Its 95% may still be its old account's reading: it stays.
        let settling = JustMoved(running(), false);
        assert!(matches!(
            move_next(&settling, NOW, "auto").unwrap(),
            Outcome::Nothing
        ));
        // Paused on a limit, its account really is out: it moves.
        let out = JustMoved(running(), true);
        assert!(matches!(
            move_next(&out, NOW, "auto").unwrap(),
            Outcome::Moved { .. }
        ));
    }

    #[test]
    fn a_replacement_that_never_reports_ready_leaves_the_old_agent_and_its_work_alone() {
        for checks_in in [Some(false), None] {
            let h = FakeHands {
                checks_in,
                in_progress_task_assignee: RefCell::new(Some("eng".into())),
                ..hands(Ok(None))
            };
            let running = Move {
                active: Some("now".into()),
                ..eng_to_work()
            };
            let error = rehire(&h, &running, &[], &["now-full".into()]).unwrap_err();
            // The new agent is stopped again; the old one keeps running.
            assert_eq!(
                *h.steps.borrow(),
                ["hire eng-moved", "ready? eng-moved", "retire eng-moved"]
            );
            assert!(h.tickets.borrow().is_empty());
            assert_eq!(h.in_progress_task_assignee.borrow().as_deref(), Some("eng"));
            assert!(error.to_string().contains("keeps its work"), "{error}");
        }
    }

    #[test]
    fn a_ticket_the_old_agent_finishes_during_the_check_in_still_gets_the_replacement_briefed() {
        // Its only pending ticket finished while the new agent started: nothing is interrupted.
        let h = FakeHands {
            pending_now: Some(Vec::new()),
            in_progress_task_assignee: RefCell::new(Some("eng".into())),
            ..hands(Ok(None))
        };
        let running = Move {
            active: Some("now".into()),
            ..eng_to_work()
        };
        assert_eq!(
            rehire(&h, &running, &[], &["now-full".into()]).unwrap(),
            Some("eng-moved".into())
        );
        let tickets = h.tickets.borrow();
        assert_eq!(tickets.len(), 1, "{tickets:?}");
        assert!(tickets[0].contains("You take over from eng"));
        assert_eq!(
            h.in_progress_task_assignee.borrow().as_deref(),
            Some("eng-moved")
        );
    }

    /// bd waiting behind another writer once kept every ticket from a busy agent's replacement.
    #[test]
    fn tickets_reach_the_replacement_even_when_its_tasks_couldnt_be_moved() {
        let h = FakeHands {
            transfer_fails: true,
            after: r#"{"tickets":[{"id":"now","full_id":"now-full","cook":"eng","status":"interrupted","text":"Fix the build"}],"reports":[{"ticket":"now","cook":"eng","outcome":"interrupted","text":"cook clocked out"}]}"#,
            ..hands(Ok(None))
        };
        let running = Move {
            active: Some("now".into()),
            ..eng_to_work()
        };
        // The move landed: what didn't goes to the Concierge, not back to the person.
        assert_eq!(
            rehire(&h, &running, &[], &["now-full".into()]).unwrap(),
            Some("eng-moved".into())
        );
        let tickets = h.tickets.borrow();
        assert_eq!(tickets.len(), 1, "{tickets:?}");
        assert!(
            tickets[0].contains("Continue interrupted ticket now"),
            "{}",
            tickets[0]
        );
        assert!(
            tickets[0].contains("It may be stale: check it against its PR and the Board, and what was already done, before acting."),
            "{}",
            tickets[0]
        );
        assert!(
            tickets[0]
                .contains("Yoke couldn't move eng's open tasks to you: assign them to yourself."),
            "{}",
            tickets[0]
        );
        assert_eq!(
            *h.concierge.borrow(),
            [(
                "Yoke replaced eng with eng-moved because its Claude login hit its usage limit. eng-moved got 1 interrupted ticket, and was told to check each against its PR and the Board before acting. Yoke couldn't move eng's open tasks on the Board to eng-moved; eng-moved was asked to take them itself. Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them.".to_string(),
                true
            )]
        );
    }

    /// A signed-in `claude` ahead of any installed one: the Rig runs this Mac's hire check under
    /// its temp HOME, where a real `claude auth status` reads signed out.
    fn signed_in_claude(rig: &crate::bridge::tests::Rig) {
        use std::os::unix::fs::PermissionsExt;
        let p = rig.dir.path().join("claude");
        std::fs::write(&p, "#!/bin/sh\necho '{\"loggedIn\":true}'\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// Replaced mid-turn, a busy agent's half-done work could be done twice: under 98% used it
    /// finishes its turn first, and the next check tries again.
    #[test]
    fn a_busy_agent_under_98_percent_finishes_its_turn_before_it_is_replaced() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;
        for (percent, waits) in [(90, true), (98, false)] {
            let rig = Rig::with_status(
                r#"{"agents":[{"name":"eng","role":"eng","state":"busy","active":"t1","queued":0}],"tickets":[],"reports":[]}"#,
            );
            signed_in_claude(&rig);
            let store = rig.bridge.store();
            let chef = rig.project(LOCAL, "chef", rig.dir.path().to_str().unwrap());
            let owner = crate::owners::current(&rig.bridge).unwrap();
            crate::owners::hired(store, &chef.id, "eng", Some(owner)).unwrap();
            crate::hired_on::hired(store, &chef.id, "eng", Some("work")).unwrap();
            let stop = crate::stop::Stop::load(store.dir());
            let live = Live {
                b: &rig.bridge,
                stop: &stop,
                threads: None,
            };
            let m = Move {
                project: chef.id.clone(),
                from: "work".into(),
                from_label: "Work".into(),
                to: "claude-default".into(),
                to_label: "This Mac".into(),
                at_percent: Some(percent),
                ..eng_to_work()
            };
            let result = live.apply(&m, "auto");
            let hired = rig.calls().iter().any(|c| c[0] == "hire");
            assert_eq!(matches!(result, Ok(Applied::Waits)), waits, "{percent}%");
            assert_eq!(hired, !waits, "{percent}%");
        }
    }

    /// A fresh hire that reads busy is still in its start-up turn, where a prompt can stop it: only
    /// idle counts as ready.
    #[test]
    fn a_new_agent_counts_as_ready_only_once_it_is_idle() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;
        for (state, ready) in [("busy", false), ("idle", true)] {
            let rig = Rig::with_status(&format!(
                r#"{{"agents":[{{"name":"eng-moved","role":"eng","state":"{state}"}}],"tickets":[],"reports":[]}}"#
            ));
            let p = rig.project(LOCAL, "chef", rig.dir.path().to_str().unwrap());
            let k = rig.bridge.kitchen_of(&p).unwrap();
            let stop = crate::stop::Stop::load(rig.bridge.store().dir());
            let hands = LiveHands {
                b: &rig.bridge,
                cook: "eng",
                project: &p,
                kitchen: &k,
                folder: String::new(),
                profile: crate::agents::Profile::default(),
                to: "work",
                owner: None,
                stop: &stop,
            };
            assert_eq!(hands.checked_in("eng-moved").unwrap(), ready, "{state}");
        }
    }

    /// A conversation resumed on another account stops at Claude Code's "This session belongs to
    /// another account", which Yoke never answers, so no agent is switched in place.
    #[test]
    fn a_move_to_another_account_never_switches_the_agent_in_place() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;
        let rig = Rig::with_status(&format!(
            r#"{{"agents":[{{"name":"eng","role":"eng","state":"idle","paused":"{WINDOW}"}}],"tickets":[],"reports":[]}}"#
        ));
        signed_in_claude(&rig);
        // A Kitchen that could: `kitchen move --account` is there.
        std::fs::write(rig.dir.path().join("kitchen-move"), "").unwrap();
        let store = rig.bridge.store();
        let chef = rig.project(LOCAL, "chef", rig.dir.path().to_str().unwrap());
        let owner = crate::owners::current(&rig.bridge).unwrap();
        crate::owners::hired(store, &chef.id, "eng", Some(owner)).unwrap();
        crate::hired_on::hired(store, &chef.id, "eng", Some("work")).unwrap();
        let stop = crate::stop::Stop::load(store.dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let m = Move {
            project: chef.id.clone(),
            from: "work".into(),
            from_label: "Work".into(),
            to: "claude-default".into(),
            to_label: "This Mac".into(),
            ..eng_to_work()
        };
        // The stand-in swarm never lists the new agent, so it never reports ready.
        let result = live.apply(&m, "auto");
        let calls = rig.calls();
        assert!(!calls.iter().any(|c| c[0] == "move"), "{calls:?}");
        assert!(
            calls.iter().any(|c| c[0] == "hire"),
            "{calls:?} {:?}",
            result.as_ref().err().map(ToString::to_string)
        );
        assert!(!calls.iter().any(|c| c[0] == "clock-out"), "{calls:?}");
        let error = result.err().unwrap().to_string();
        assert!(error.contains("didn't report ready"), "{error}");
    }

    /// Both on a full account and paused on its limit, on a Kitchen that could cut the lead over:
    /// the lead stays on its login, and the agent beside it is replaced.
    #[test]
    fn the_lead_keeps_its_login_while_the_agent_beside_it_is_replaced() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;
        let status = format!(
            r#"{{"agents":[{{"name":"sous","role":"sous","state":"idle","paused":"{WINDOW}","lead_cutover":{{"account":"work","moving":false}}}},{{"name":"eng","role":"eng","state":"idle","paused":"{WINDOW}"}}],"tickets":[],"reports":[]}}"#
        );
        let rig = Rig::with_status(&status);
        signed_in_claude(&rig);
        rig.kitchen_cases("  move) case \" $* \" in *\" --help \"*) echo ' --account ACCOUNT --cutover' ;; *) exit 1 ;; esac ;;");
        let store = rig.bridge.store();
        let chef = rig.project(LOCAL, "chef", rig.dir.path().to_str().unwrap());
        let owner = crate::owners::current(&rig.bridge).unwrap();
        for cook in ["sous", "eng"] {
            crate::owners::hired(store, &chef.id, cook, Some(owner.clone())).unwrap();
            crate::hired_on::hired(store, &chef.id, cook, Some("work")).unwrap();
        }

        // The planner offers only the agent, and the plan says the lead stays.
        let mut st = crate::bridge::parse_status(&status).unwrap();
        for a in &mut st.agents {
            a.owner = Some(crate::owners::OwnerView {
                name: me().name,
                user_id: me().user_id,
                this_mac: false,
            });
        }
        let names: Vec<_> = cooks_of("p", st.clone()).map(|c| c.name).collect();
        assert_eq!(names, ["eng"]);
        let inputs: Vec<_> = st.agents.into_iter().map(|a| plan_input("p", a)).collect();
        let saved = ["claude-default".to_string()].into();
        let empty = BTreeSet::new();
        let plan: Vec<_> = classify(&inputs, &saved, Some(&me()), &empty, &empty)
            .into_iter()
            .map(|p| (p.cook, p.how))
            .collect();
        assert_eq!(
            plan,
            [
                ("sous".to_string(), PlanHow::Concierge),
                ("eng".to_string(), PlanHow::Replaced),
            ]
        );

        // Asked directly, the lead is refused before any Kitchen call; the agent is replaced.
        let stop = crate::stop::Stop::load(store.dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let to_mac = |cook: &str| Move {
            project: chef.id.clone(),
            cook: cook.into(),
            from: "work".into(),
            from_label: "Work".into(),
            to: "claude-default".into(),
            to_label: "This Mac".into(),
            active: None,
            renamed: None,
            at_percent: None,
        };
        let lead = live
            .apply(&to_mac("sous"), "button")
            .err()
            .unwrap()
            .to_string();
        assert!(lead.contains("the lead keeps its account"), "{lead}");
        assert!(
            !rig.calls()
                .iter()
                .any(|c| matches!(c[0].as_str(), "move" | "hire" | "clock-out" | "release")),
            "{:?}",
            rig.calls()
        );
        // The stand-in swarm never lists the new agent, so it never reports ready.
        let _ = live.apply(&to_mac("eng"), "button");
        let calls = rig.calls();
        let hires: Vec<_> = calls.iter().filter(|c| c[0] == "hire").collect();
        assert_eq!(hires.len(), 1, "{calls:?}");
        assert_ne!(hires[0].last().map(String::as_str), Some("sous"));
        assert!(!calls.iter().any(|c| c[0] == "move"), "{calls:?}");
        assert!(
            !calls
                .iter()
                .any(|c| c[0] == "clock-out" && c.iter().any(|a| a == "sous")),
            "{calls:?}"
        );
        assert!(pending_leads(&move_log(store).unwrap()).is_empty());
    }

    /// Records the fallback's steps in order; `hire` answers with `hire_says`.
    struct FakeHands {
        names: Vec<String>,
        hire_says: std::result::Result<Option<String>, String>,
        /// What an earlier failed try hired.
        earlier: Option<&'static str>,
        prepare_fails: bool,
        retire_fails: bool,
        handoff_fails: bool,
        transfer_fails: bool,
        /// The replacement reports ready; `None`: the check itself fails.
        checks_in: Option<bool>,
        /// The old agent's pending tickets when read again after the check-in.
        pending_now: Option<Vec<String>>,
        /// Whether the old agent is busy after the check-in; `None`: that read fails.
        busy_now: Option<bool>,
        after: &'static str,
        /// Sending to the Concierge fails.
        concierge_fails: bool,
        concierge_paused: bool,
        /// Whether `interrupted` fails.
        interrupted_fails: bool,
        steps: RefCell<Vec<String>>,
        tickets: RefCell<Vec<String>>,
        /// What the Concierge was sent, and whether as an ask.
        concierge: RefCell<Vec<(String, bool)>>,
        in_progress_task_assignee: RefCell<Option<String>>,
    }

    impl Hands for FakeHands {
        fn names(&self) -> Result<Vec<String>> {
            Ok(self.names.clone())
        }
        fn tried_before(&self, _cook: &str) -> Result<Option<String>> {
            Ok(self.earlier.map(str::to_string))
        }
        fn hire(&self, name: &str) -> Result<Option<String>> {
            self.steps.borrow_mut().push(format!("hire {name}"));
            self.hire_says.clone().map_err(BridgeError::Failed)
        }
        fn checked_in(&self, name: &str) -> Result<bool> {
            self.steps.borrow_mut().push(format!("ready? {name}"));
            self.checks_in.ok_or_else(|| failed("Stop is on"))
        }
        fn busy(&self, _cook: &str) -> Result<bool> {
            self.busy_now
                .ok_or_else(|| failed("couldn't read the swarm"))
        }
        fn recount(&self, _cook: &str) -> Result<(Vec<InterruptedTicket>, Vec<String>)> {
            self.pending_now
                .clone()
                .map(|p| (Vec::new(), p))
                .ok_or_else(|| failed("couldn't read the swarm"))
        }
        fn interrupted(&self, name: &str, pending: &[String]) -> Result<Vec<InterruptedTicket>> {
            assert!(self.steps.borrow().iter().any(|s| s == "retire eng"));
            if self.interrupted_fails {
                return Err(failed("couldn't read the swarm"));
            }
            interrupted_tickets(self.after, name, pending)
        }
        fn tell_concierge(&self, text: &str, ask: bool) -> Result<Told> {
            self.steps.borrow_mut().push("concierge".into());
            if self.concierge_fails {
                return Err(BridgeError::NotDelivered("no Concierge".into()));
            }
            self.concierge.borrow_mut().push((text.into(), ask));
            Ok(if self.concierge_paused {
                Told::Paused
            } else {
                Told::Reached
            })
        }
        fn concierge_unreached(&self, _m: &Move, name: &str, paused: bool) -> Result<()> {
            let how = if paused { " (paused)" } else { "" };
            self.steps
                .borrow_mut()
                .push(format!("unreached {name}{how}"));
            Ok(())
        }
        fn hold_old(&self, m: &Move) -> Result<()> {
            self.steps.borrow_mut().push(format!("hold {}", m.cook));
            Ok(())
        }
        fn prepare_handoff(&self, _m: &Move, replacement: &str, _pending: &[String]) -> Result<()> {
            self.steps
                .borrow_mut()
                .push(format!("prepare {replacement}"));
            if self.prepare_fails {
                return Err(BridgeError::Store("disk full".into()));
            }
            Ok(())
        }
        fn retire(&self, name: &str) -> Result<()> {
            self.steps.borrow_mut().push(format!("retire {name}"));
            if self.retire_fails {
                Err(failed("clock-out failed"))
            } else {
                Ok(())
            }
        }
        fn transfer_tasks(&self, from: &str, to: &str) -> Result<Vec<String>> {
            if self.transfer_fails {
                return Err(failed("bd timed out"));
            }
            let mut assignee = self.in_progress_task_assignee.borrow_mut();
            if assignee.as_deref() != Some(from) {
                return Ok(Vec::new());
            }
            assert!(self
                .steps
                .borrow()
                .iter()
                .any(|s| s == &format!("retire {from}")));
            *assignee = Some(to.into());
            Ok(vec!["task-build".into()])
        }
        fn hand_off(&self, name: &str, text: &str, _original: Option<&str>) -> Result<()> {
            self.steps.borrow_mut().push(format!("ticket {name}"));
            self.tickets.borrow_mut().push(text.into());
            if self.handoff_fails {
                Err(failed("ticket delivery wasn't confirmed"))
            } else {
                Ok(())
            }
        }
    }

    /// An idle agent below 98% can take a ticket while its replacement checks in: it keeps
    /// its turn and the unused replacement stops, so no work is cut off or done twice.
    #[test]
    fn an_agent_that_turns_busy_during_the_check_in_keeps_its_turn_below_98_percent() {
        let at = |percent: u8| Move {
            at_percent: Some(percent),
            ..eng_to_work()
        };
        for busy_now in [Some(true), None] {
            let h = FakeHands {
                busy_now,
                in_progress_task_assignee: RefCell::new(Some("eng".into())),
                ..hands(Ok(None))
            };
            assert_eq!(rehire(&h, &at(97), &[], &["t1".into()]).unwrap(), None);
            assert_eq!(
                *h.steps.borrow(),
                ["hire eng-moved", "ready? eng-moved", "retire eng-moved"],
                "{busy_now:?}"
            );
            assert!(h.tickets.borrow().is_empty());
            assert_eq!(h.in_progress_task_assignee.borrow().as_deref(), Some("eng"));
        }
        // Still idle, or at 98% where its turn could run the account out: it is replaced.
        let idle = hands(Ok(None));
        assert_eq!(
            rehire(&idle, &at(97), &[], &[]).unwrap().as_deref(),
            Some("eng-moved")
        );
        let full = FakeHands {
            busy_now: Some(true),
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&full, &at(98), &[], &[]).unwrap().as_deref(),
            Some("eng-moved")
        );
        assert!(full.steps.borrow().iter().any(|s| s == "retire eng"));
        // Paused on its limit (no percent), its turn has already stopped.
        let paused = FakeHands {
            busy_now: Some(true),
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&paused, &eng_to_work(), &[], &[])
                .unwrap()
                .as_deref(),
            Some("eng-moved")
        );
    }

    #[test]
    fn a_busy_agent_at_97_point_6_percent_is_not_counted_as_98() {
        assert_eq!(whole_percent(97.6), 97);
        assert_eq!(whole_percent(98.0), 98);
        let busy = Cook {
            busy: true,
            ..cook("eng", None, None, Some(me()))
        };
        let pick = |used: f64| {
            let accts = [
                acct("claude-default", "Main", Some(used)),
                acct("w", "Work", Some(10.0)),
            ];
            pick_at(
                std::slice::from_ref(&busy),
                &accts,
                Some(&me()),
                NOW,
                Some(90.0),
            )
            .map(|m| m.at_percent)
        };
        assert_eq!(pick(97.6), None);
        assert_eq!(pick(98.0), Some(Some(98)));
    }

    /// The busiest account's agent is busy below 98% and waits for its turn to end: another
    /// account's idle agent still moves in the same pass.
    #[test]
    fn a_busy_agent_that_waits_doesnt_hold_back_another_accounts_move() {
        let accts = [
            acct("claude-default", "Main", Some(97.0)),
            acct("a", "Agents", Some(95.0)),
            acct("w", "Work", Some(10.0)),
        ];
        let busy = Cook {
            busy: true,
            ..cook("busy", None, None, Some(me()))
        };
        let idle = Cook {
            active: None,
            ..cook("idle", Some("a"), None, Some(me()))
        };
        let m = pick_at(&[busy, idle], &accts, Some(&me()), NOW, Some(90.0)).unwrap();
        assert_eq!(
            (
                m.cook.as_str(),
                m.from.as_str(),
                m.to.as_str(),
                m.at_percent
            ),
            ("idle", "a", "w", Some(95))
        );
    }

    fn hands(hire_says: std::result::Result<Option<String>, String>) -> FakeHands {
        FakeHands {
            names: vec!["eng".into(), "qa".into()],
            hire_says,
            earlier: None,
            prepare_fails: false,
            retire_fails: false,
            handoff_fails: false,
            transfer_fails: false,
            checks_in: Some(true),
            pending_now: None,
            busy_now: Some(false),
            after: r#"{"tickets":[],"reports":[]}"#,
            concierge_fails: false,
            concierge_paused: false,
            interrupted_fails: false,
            steps: RefCell::default(),
            tickets: RefCell::default(),
            concierge: RefCell::default(),
            in_progress_task_assignee: RefCell::default(),
        }
    }

    #[test]
    fn an_in_progress_task_follows_the_replacement_in_both_directions() {
        let mut h = hands(Ok(None));
        h.in_progress_task_assignee.replace(Some("eng".into()));
        let forward = eng_to_work();
        let moved = rehire(&h, &forward, &[], &[]).unwrap().unwrap();
        assert_eq!(
            h.in_progress_task_assignee.borrow().as_deref(),
            Some(moved.as_str())
        );
        assert!(h.tickets.borrow()[0].contains("task-build"));

        h.names = vec![moved.clone()];
        let back = Move {
            cook: moved,
            from: forward.to.clone(),
            to: forward.from.clone(),
            ..forward
        };
        assert_eq!(rehire(&h, &back, &[], &[]).unwrap().as_deref(), Some("eng"));
        assert_eq!(h.in_progress_task_assignee.borrow().as_deref(), Some("eng"));
        assert!(h.tickets.borrow()[1].contains("task-build"));
    }

    #[test]
    fn the_replacement_is_hired_before_cutover_and_briefed_after_it() {
        let h = hands(Ok(None));
        assert_eq!(
            rehire(&h, &eng_to_work(), &[], &[]).unwrap().as_deref(),
            Some("eng-moved")
        );
        assert_eq!(
            *h.steps.borrow(),
            [
                "hire eng-moved",
                "ready? eng-moved",
                "prepare eng-moved",
                "retire eng",
                "ticket eng-moved",
                "concierge"
            ]
        );
        // All went: the Concierge is only told, not asked.
        assert_eq!(h.concierge.borrow().len(), 1);
        assert!(!h.concierge.borrow()[0].1);
    }

    #[test]
    fn a_busy_replacement_only_replays_work_interrupted_by_this_retirement_in_queue_order() {
        let before = interrupted_tickets(
            r#"{"tickets":[{"id":"old","cook":"eng","status":"interrupted","text":"An old interruption"}],
                "reports":[{"ticket":"old","cook":"eng","outcome":"interrupted","text":"cook clocked out"}]}"#,
            "eng",
            &[],
        )
        .unwrap();
        let h = FakeHands {
            after: r#"{
                "tickets":[
                    {"id":"old","cook":"eng","status":"interrupted","text":"An old interruption"},
                    {"id":"t1","cook":"eng","status":"completed","text":"Already finished"},
                    {"id":"first","full_id":"first-full","cook":"eng","status":"interrupted","text":"Active work","from":"sous"},
                    {"id":"later","cook":"eng","status":"interrupted","text":"Newly queued work"},
                    {"id":"else","cook":"eng","status":"interrupted","text":"An unrelated interruption"},
                    {"id":"other","cook":"qa","status":"interrupted","text":"Belongs to another cook"}
                ],
                "reports":[
                    {"ticket":"later","cook":"eng","outcome":"interrupted","text":"cook clocked out"},
                    {"ticket":"first","cook":"eng","outcome":"interrupted","text":"cook clocked out"},
                    {"ticket":"t1","cook":"eng","outcome":"done","text":"Finished before the move"},
                    {"ticket":"old","cook":"eng","outcome":"interrupted","text":"cook clocked out"},
                    {"ticket":"else","cook":"eng","outcome":"interrupted","text":"session exited"},
                    {"ticket":"other","cook":"qa","outcome":"interrupted","text":"cook clocked out"}
                ]}"#,
            ..hands(Ok(None))
        };
        let running = Move {
            at_percent: Some(91),
            ..eng_to_work()
        };
        rehire(&h, &running, &before, &["first-full".into()]).unwrap();
        assert_eq!(
            *h.steps.borrow(),
            [
                "hire eng-moved",
                "ready? eng-moved",
                "prepare eng-moved",
                "retire eng",
                "ticket eng-moved",
                "ticket eng-moved",
                "concierge"
            ]
        );
        let tickets = h.tickets.borrow();
        assert!(tickets[0].contains("first-full from sous") && tickets[0].ends_with("Active work"));
        assert!(
            tickets[1].contains("interrupted ticket later")
                && tickets[1].ends_with("Newly queued work")
        );
    }

    /// The old agent may still be running its tickets: none go to the new one, and the Concierge
    /// is asked to see to both agents.
    #[test]
    fn an_unconfirmed_retirement_does_not_replay_live_tickets() {
        let h = FakeHands {
            retire_fails: true,
            in_progress_task_assignee: RefCell::new(Some("eng".into())),
            after: r#"{
                "tickets":[{"id":"t1","cook":"eng","status":"interrupted","text":"Queued work"}],
                "reports":[{"ticket":"t1","cook":"eng","outcome":"interrupted","text":"cook clocked out"}]
            }"#,
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&h, &eng_to_work(), &[], &["t1".into()]).unwrap(),
            Some("eng-moved".into())
        );
        assert_eq!(h.in_progress_task_assignee.borrow().as_deref(), Some("eng"));
        assert!(h.tickets.borrow().is_empty());
        assert_eq!(
            *h.steps.borrow(),
            [
                "hire eng-moved",
                "ready? eng-moved",
                "prepare eng-moved",
                "retire eng",
                "concierge",
                "hold eng"
            ]
        );
        assert_eq!(
            *h.concierge.borrow(),
            [(
                "Yoke started eng-moved to replace eng because its Claude login hit its usage limit. Yoke couldn't confirm that eng stopped, so it sent eng-moved none of eng's tickets (ticket t1). If eng still runs, retire it before eng-moved takes them. Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them.".to_string(),
                true
            )]
        );
    }

    /// A retirement whose interruption reports Yoke doesn't recognize leaves it unsure which
    /// tickets it cut off: none are replayed, the new agent still gets its brief, and the
    /// Concierge is asked to check the tickets by id.
    #[test]
    fn unrecognized_interruption_reports_ask_the_concierge_to_check_the_tickets() {
        let h = FakeHands {
            after: r#"{
                "tickets":[{"id":"t1","cook":"eng","status":"interrupted","text":"Queued work"}],
                "reports":[{"ticket":"t1","cook":"eng","outcome":"interrupted","text":"agent retired"}]
            }"#,
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&h, &eng_to_work(), &[], &["t1".into()]).unwrap(),
            Some("eng-moved".into())
        );
        let tickets = h.tickets.borrow();
        assert_eq!(tickets.len(), 1, "{tickets:?}");
        assert!(
            tickets[0].starts_with("You take over from eng,"),
            "{}",
            tickets[0]
        );
        assert!(
            !tickets[0].contains("Continue interrupted ticket"),
            "{}",
            tickets[0]
        );
        assert_eq!(
            *h.concierge.borrow(),
            [(
                "Yoke replaced eng with eng-moved because its Claude login hit its usage limit. eng-moved got 0 interrupted tickets, and was told to check each against its PR and the Board before acting. Yoke couldn't confirm which of eng's tickets its retirement cut off (ticket t1), so none went to eng-moved. Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them.".to_string(),
                true
            )]
        );
    }

    #[test]
    fn an_unconfirmed_handoff_stops_replay_and_asks_the_concierge_about_the_rest() {
        let h = FakeHands {
            handoff_fails: true,
            after: r#"{
                "tickets":[
                    {"id":"t1","cook":"eng","status":"interrupted","text":"First"},
                    {"id":"t2","cook":"eng","status":"interrupted","text":"Second"}
                ],
                "reports":[
                    {"ticket":"t1","cook":"eng","outcome":"interrupted","text":"cook clocked out"},
                    {"ticket":"t2","cook":"eng","outcome":"interrupted","text":"cook clocked out"}
                ]
            }"#,
            ..hands(Ok(None))
        };
        let m = eng_to_work();
        assert_eq!(
            rehire(&h, &m, &[], &["t1".into()]).unwrap(),
            Some("eng-moved".into())
        );
        // The first ticket may have gone: neither it nor the next is sent again.
        assert_eq!(
            *h.steps.borrow(),
            [
                "hire eng-moved",
                "ready? eng-moved",
                "prepare eng-moved",
                "retire eng",
                "ticket eng-moved",
                "concierge"
            ]
        );
        assert_eq!(
            *h.concierge.borrow(),
            [(
                "Yoke replaced eng with eng-moved because its Claude login hit its usage limit. eng-moved got 0 interrupted tickets, and was told to check each against its PR and the Board before acting. Yoke couldn't confirm that eng-moved got eng's interrupted tickets (tickets t1, t2). Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them.".to_string(),
                true
            )]
        );

        // While the handover runs, the agent is held and the person sees nothing to do.
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log_move_detail(
            &store,
            &m,
            HANDOFF_PENDING,
            NOW,
            Some("Check the handover to the new agent."),
        )
        .unwrap();
        assert_eq!(last_move(&store).unwrap(), None);
        assert!(held_agents(&store, NOW)
            .unwrap()
            .contains(&("p".into(), "eng".into())));
        assert!(handoff_failures(&store).unwrap().is_empty());
        // A failed handover logged by an earlier Yoke asked the person to resend tickets by id:
        // it is shown plainly.
        log_move_detail(
            &store,
            &m,
            "failed",
            NOW,
            Some("The old agent was retired. Check the new agent's queue before resending interrupted ticket t1 or any later tickets from the swarm's history."),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(move_state(&store, 0, true, NOW).unwrap()).unwrap(),
            serde_json::json!({
                "last": null,
                "held": [],
                "switch_at": 0,
                "move_paused": true,
                "kept": [],
                "failures": [{
                    "at": NOW,
                    "detail": "Yoke couldn't confirm that all of this agent's work reached the new agent.",
                    "project": "p",
                    "cook": "eng"
                }]
            })
        );
        log_move(&store, &m, "auto", NOW + 1).unwrap();
        assert!(move_state(&store, 0, true, NOW)
            .unwrap()
            .failures
            .is_empty());
    }

    /// Kitchen marks the ticket a limit stopped `paused`, not `interrupted`, and leaves it so when
    /// the agent is retired.
    #[test]
    fn a_paused_agents_replacement_resumes_the_ticket_the_limit_stopped() {
        let history = |pause: &str, stopped: &str| {
            serde_json::json!({
                "agents": [{"agent": {"name": "eng", "paused": pause}}],
                "tickets": [
                    {"id": "old", "cook": "eng", "status": "paused", "text": "Stopped long ago"},
                    {"id": "done", "cook": "eng", "status": "completed", "text": "Finished"},
                    {"id": "now", "full_id": "now-full", "cook": "eng", "status": stopped, "text": "Fix the login", "from": "sous"},
                    {"id": "hers", "cook": "qa", "status": "paused", "text": "Belongs to another cook"},
                    {"id": "next", "cook": "eng", "status": "queued", "text": "Then the logout"},
                ],
                "reports": [
                    {"ticket": "old", "cook": "eng", "outcome": "paused", "text": SPEND},
                    {"ticket": "done", "cook": "eng", "outcome": "completed", "text": "Finished"},
                    {"ticket": "now", "cook": "eng", "outcome": "paused", "text": SPEND},
                    {"ticket": "hers", "cook": "qa", "outcome": "paused", "text": SPEND},
                    {"ticket": null, "cook": "eng", "outcome": "paused", "text": SPEND},
                ],
            })
        };
        let full = history(SPEND, "paused").to_string();
        let none = BTreeSet::new();
        let pending = pending_tickets(&full, "eng", &none).unwrap();
        assert_eq!(pending, ["now-full", "next"]);
        // Paused for another reason, or since finished: not the limit's to hand over.
        let login = history("authentication_failed: Login expired", "paused").to_string();
        assert_eq!(pending_tickets(&login, "eng", &none).unwrap(), ["next"]);
        let finished = history(SPEND, "completed").to_string();
        assert_eq!(pending_tickets(&finished, "eng", &none).unwrap(), ["next"]);

        // An earlier eng was stopped on `now` and its replacement has it. This eng, given the name
        // since, paused before it finished anything.
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let route = TicketRoute {
            ticket: "again".into(),
            cook: "eng-moved".into(),
            at: 1,
        };
        record_ticket_move(&store, "p", "now", route).unwrap();
        let handed = handed_over(&store, "p").unwrap();
        assert_eq!(pending_tickets(&full, "eng", &handed).unwrap(), ["next"]);
        assert!(handed_over(&store, "other").unwrap().is_empty());
        // A report's short ID that fits two tickets doesn't say which one the limit stopped.
        let mut twice = history(SPEND, "paused");
        twice["tickets"][1]["id"] = "now".into();
        assert!(pending_tickets(&twice.to_string(), "eng", &none).is_err());

        let mut after = history(SPEND, "paused");
        after["tickets"][4]["status"] = "interrupted".into();
        after["reports"].as_array_mut().unwrap().push(serde_json::json!(
            {"ticket": "next", "cook": "eng", "outcome": "interrupted", "text": "cook clocked out"}
        ));
        let h = FakeHands {
            after: after.to_string().leak(),
            ..hands(Ok(None))
        };
        rehire(&h, &eng_to_work(), &[], &pending).unwrap();
        let tickets = h.tickets.borrow();
        assert_eq!(tickets.len(), 2, "{tickets:?}");
        assert!(tickets[0].contains("Its open ticket was now-full"));
        assert!(tickets[0].ends_with("Fix the login"));
        assert!(tickets[1].ends_with("Then the logout"));
    }

    /// Its limit reset while a handover had started or its stop wasn't confirmed: resumed, it would
    /// do the work its replacement has. A move back, a failed start or an hour gone lets it resume.
    #[test]
    fn an_agent_whose_replacement_may_have_its_work_is_not_resumed_when_its_limit_resets() {
        use crate::bridge::tests::Rig;
        let now = now_secs();
        let earlier = BridgeError::Failed(format!("{HANDOFF_PROBLEM}A new agent may be running."));
        let started = failed("the new agent didn't start");
        for (what, resumes) in [
            ("unconfirmed", false),
            ("pending", false),
            ("earlier try may run", true),
            ("unconfirmed an hour ago", true),
            ("start failed", true),
            ("moved back", true),
        ] {
            let rig = Rig::with_status(
                r#"{"agents":[{"name":"eng","role":"eng","state":"paused"}],"tickets":[]}"#,
            );
            let store = rig.bridge.store();
            let project = rig.project(crate::store::LOCAL, "chef", "/work/chef").id;
            let m = Move {
                project: project.clone(),
                ..eng_to_work()
            };
            match what {
                "unconfirmed" => log_moved(store, &m, "auto", now, true),
                "unconfirmed an hour ago" => log_moved(store, &m, "auto", now - RETRY_AFTER, true),
                "pending" => log_move_line(store, &m, HANDOFF_PENDING, now, Some(""), None),
                "earlier try may run" => log_failed(store, &m, &earlier, None, now),
                "start failed" => log_failed(store, &m, &started, None, now),
                _ => log_move(store, &m, "undo", now),
            }
            .unwrap();
            let stop = crate::stop::Stop::load(store.dir());
            let live = Live {
                b: &rig.bridge,
                stop: &stop,
                threads: None,
            };
            let mut eng = cook("eng", None, Some("rate_limit: weekly limit reached"), None);
            eng.project = project;
            assert_eq!(live.release(&eng).is_ok(), resumes, "{what}");
            let resumed = rig
                .calls()
                .iter()
                .any(|c| c.iter().any(|a| a.contains("release")));
            assert_eq!(resumed, resumes, "{what}: {:?}", rig.calls());
        }
    }

    /// A press of Move paused agents is handing the agent over when its limit resets: the resume
    /// waits for it, then sees the handover.
    #[test]
    fn a_resume_waits_for_a_move_under_way() {
        use crate::bridge::tests::Rig;
        let rig = Rig::with_status(
            r#"{"agents":[{"name":"eng","role":"eng","state":"paused"}],"tickets":[]}"#,
        );
        let store = rig.bridge.store();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef").id;
        let m = Move {
            project: project.clone(),
            ..eng_to_work()
        };
        let mut eng = cook("eng", None, Some("rate_limit: weekly limit reached"), None);
        eng.project = project;
        let stop = crate::stop::Stop::load(store.dir());
        let moving = MOVE.lock().unwrap_or_else(|e| e.into_inner());
        std::thread::scope(|s| {
            let (done, finished) = std::sync::mpsc::channel();
            let (b, stop, eng) = (&rig.bridge, &stop, &eng);
            s.spawn(move || {
                let live = Live {
                    b,
                    stop,
                    threads: None,
                };
                done.send(live.release(eng).is_ok()).unwrap();
            });
            let early = finished.recv_timeout(std::time::Duration::from_secs(1));
            log_move_line(store, &m, HANDOFF_PENDING, now_secs(), Some(""), None).unwrap();
            drop(moving);
            assert!(early.is_err(), "it resumed the agent during the move");
            assert!(!finished.recv().unwrap());
        });
        assert!(
            !rig.calls().iter().flatten().any(|a| a.contains("release")),
            "{:?}",
            rig.calls()
        );
    }

    #[test]
    fn an_agent_recorded_under_your_earlier_account_id_is_read_planned_and_moved_as_yours() {
        use crate::bridge::tests::Rig;
        let rig = Rig::with_status(
            r#"{"agents":[{"name":"eng","role":"eng","state":"busy","active":"t1"},{"name":"qa","role":"eng","state":"busy"}]}"#,
        );
        let store = rig.bridge.store();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef").id;
        let me = crate::owners::tests::sign_in_again(store, &project, "eng", "qa");
        crate::hired_on::hired(store, &project, "eng", Some("work")).unwrap();
        let stop = crate::stop::Stop::load(store.dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let (cooks, _, who) = live.read().unwrap();
        assert_eq!(who.as_ref(), Some(&me));
        let mine = |name: &str| {
            let c = cooks.iter().find(|c| c.name == name).unwrap();
            same_person(c.owner.as_ref().unwrap(), &me)
        };
        assert!(mine("eng") && !mine("qa"));
        let plan = move_plan(&rig.bridge).unwrap();
        let not_yours = |name: &str| {
            let p = plan.iter().find(|p| p.cook == name).unwrap();
            p.how == PlanHow::NotYours
        };
        assert!(!not_yours("eng") && not_yours("qa"));
        let mv = |cook: &str, from: &str| Move {
            project: project.clone(),
            cook: cook.into(),
            from: from.into(),
            from_label: "Work".into(),
            to: "claude-default".into(),
            to_label: "This Mac".into(),
            active: None,
            renamed: None,
            at_percent: Some(90),
        };
        // Past the owner check: busy below 98%, it finishes its turn before it is replaced.
        let waits = live.apply(&mv("eng", "work"), "auto");
        assert!(matches!(waits.unwrap(), Applied::Waits));
        // Qa's owner only goes by the person's name: it stays while they haven't said whether it is
        // theirs and after a no, and is theirs to move after a yes.
        let qa_moves = || {
            let plan = move_plan(&rig.bridge).unwrap();
            let planned = plan
                .iter()
                .any(|p| p.cook == "qa" && p.how != PlanHow::NotYours);
            let (cooks, _, _) = live.read().unwrap();
            let qa = cooks.iter().find(|c| c.name == "qa").unwrap();
            let read = same_person(qa.owner.as_ref().unwrap(), &me);
            let owner_refused = live
                .apply(&mv("qa", "work"), "auto")
                .is_err_and(|e| e.to_string().contains("owner or runtime changed"));
            assert_eq!((planned, read), (!owner_refused, !owner_refused));
            read
        };
        assert!(!qa_moves());
        let answer = |yours| {
            crate::owners::claim(store, "user_now", "user_other", yours).unwrap();
        };
        answer(Some(false));
        assert!(!qa_moves());
        answer(None);
        assert!(!qa_moves());
        answer(Some(true));
        assert!(qa_moves());
    }

    /// The log names agents, and a name is used again: once a replacement took over, a new agent
    /// under the old name starts free.
    #[test]
    fn an_agent_given_a_moved_agents_name_moves_when_it_pauses_even_to_an_account_with_no_usage() {
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let stop = crate::stop::Stop::load(store.dir());
        let live = Live {
            b: &rig.bridge,
            stop: &stop,
            threads: None,
        };
        let eng = eng_to_work();
        let qa = Move {
            cook: "qa".into(),
            ..eng.clone()
        };
        let held = || held_agents(store, NOW).unwrap();
        let names = |n: &[&str]| -> BTreeSet<(String, String)> {
            n.iter().map(|n| ("p".into(), n.to_string())).collect()
        };
        for m in [&eng, &qa] {
            log_move_detail(store, m, HANDOFF_PENDING, NOW, Some("Check it.")).unwrap();
        }
        assert_eq!(held(), names(&["eng", "qa"]));
        // Eng's handover finished. Qa's didn't, but the old qa was retired.
        let renamed = Move {
            renamed: Some("eng-moved".into()),
            ..eng
        };
        log_move(store, &renamed, "auto", NOW + 1).unwrap();
        // Qa's failure, as an earlier Yoke logged a handover whose tickets it couldn't read.
        let error = BridgeError::Failed(format!(
            "{HANDOFF_PROBLEM}The old agent was retired. Check its interrupted tickets in the swarm's history before sending them to the new agent."
        ));
        live.log_failure(&qa, &error).unwrap();
        assert_eq!(held(), names(&[]));
        // The person still sees that line, said plainly.
        let failures = handoff_failures(store).unwrap();
        assert_eq!(failures.len(), 1);
        assert_eq!(
            failures[0].detail,
            "Yoke couldn't confirm that all of this agent's work reached the new agent."
        );

        let mut f = fake(false, false);
        f.held = held();
        f.expired.insert("w".into());
        f.accts[1].view.meter = None;
        f.accts.push(acct("s", "Spare", None));
        let out = move_next(&f, NOW, "auto").unwrap();
        assert!(matches!(out, Outcome::Moved { moved } if moved.to == "s"));
        assert_eq!(
            *f.logged.borrow(),
            ["refused:Out eng Main->Work", "auto eng Main->Spare"]
        );

        // A Move back still holds the agent under the name it came back with.
        let back = Move {
            cook: "eng-moved".into(),
            renamed: Some("eng".into()),
            ..renamed
        };
        log_move(store, &back, "undo", NOW + 2).unwrap();
        assert_eq!(held(), names(&["eng"]));
        // So does a handover whose old agent may still be running.
        log_move_detail(
            store,
            &qa,
            "failed",
            NOW + 3,
            Some("The new agent is ready but Yoke couldn't confirm that the old one stopped."),
        )
        .unwrap();
        assert_eq!(held(), names(&["eng", "qa"]));
    }

    #[test]
    fn a_short_report_id_shared_by_two_tickets_is_not_replayed() {
        let history = r#"{
            "tickets": [
                {"id":"abc12345","full_id":"abc12345-first","cook":"eng","status":"interrupted","text":"One"},
                {"id":"abc12345","full_id":"abc12345-second","cook":"eng","status":"completed","text":"Two"}
            ],
            "reports": [
                {"ticket":"abc12345","cook":"eng","outcome":"interrupted","text":"cook clocked out"}
            ]
        }"#;
        assert!(interrupted_tickets(history, "eng", &[]).is_err());
    }

    #[test]
    fn ticket_routes_follow_consecutive_moves_only_within_the_original_project() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let first = TicketRoute {
            ticket: "new".into(),
            cook: "eng-moved".into(),
            at: 10,
        };
        let second = TicketRoute {
            ticket: "latest".into(),
            cook: "eng".into(),
            at: 20,
        };
        record_ticket_move(&store, "p", "old", first).unwrap();
        record_ticket_move(&store, "p", "new", second.clone()).unwrap();
        assert_eq!(ticket_route(&store, "p", "old"), Some(second));
        assert_eq!(ticket_route(&store, "other", "old"), None);
        forget_ticket_routes(&store, "p").unwrap();
        assert_eq!(ticket_route(&store, "p", "old"), None);
    }

    #[test]
    fn move_and_handover_problems_never_name_an_agent_by_its_kitchen_name() {
        let names_a_cook = |text: &str| {
            text.split(|c: char| !(c.is_alphanumeric() || c == '-'))
                .any(|w| w == "eng" || w == "qa" || w.starts_with("eng-moved"))
        };
        let err = |r: Result<Option<String>>| r.unwrap_err().to_string();
        let guest = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        let mut gone = eng_to_work();
        gone.cook = "qa".into();
        let texts = [
            err(rehire(
                &hands(Ok(Some(
                    "eng-moved is already used or reserved here: choose another name.".into(),
                ))),
                &eng_to_work(),
                &[],
                &[],
            )),
            err(rehire(
                &hands(Err("kitchen: eng could not be cloned".into())),
                &eng_to_work(),
                &[],
                &[],
            )),
            move_back(&moved(Some(guest), false), &eng_to_work())
                .unwrap_err()
                .to_string(),
            move_back(&moved(Some(me()), false), &gone)
                .unwrap_err()
                .to_string(),
            err(rehire(
                &hands(Err("kitchen refused".into())),
                &eng_to_work(),
                &[],
                &[],
            )),
            // A handover that couldn't be recorded, whose new agent did or didn't stop again.
            err(rehire(
                &FakeHands {
                    prepare_fails: true,
                    ..hands(Ok(None))
                },
                &eng_to_work(),
                &[],
                &[],
            )),
            err(rehire(
                &FakeHands {
                    prepare_fails: true,
                    retire_fails: true,
                    ..hands(Ok(None))
                },
                &eng_to_work(),
                &[],
                &[],
            )),
        ];
        for text in &texts {
            assert!(text.contains("Yoke couldn't move the agent: "), "{text}");
            assert!(!names_a_cook(text), "{text}");
        }
        // What the person sees of a handover: the line for a Concierge Yoke couldn't reach, and
        // an earlier Yoke's failed handover, which named the agents' tickets.
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log_unreached(&store, "p", "eng-moved", "eng", NOW).unwrap();
        let mut qa = eng_to_work();
        qa.cook = "qa".into();
        log_move_detail(&store, &qa, "failed", NOW, Some("Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again. Tickets seen before retirement: eng-1.")).unwrap();
        let shown = handoff_failures(&store).unwrap();
        assert_eq!(shown.len(), 2, "{shown:?}");
        for failure in &shown {
            assert!(!names_a_cook(&failure.detail), "{}", failure.detail);
        }
        let detail = handover_detail(&["t1".into()]);
        assert!(detail.contains("t1") && !names_a_cook(&detail), "{detail}");
    }

    #[test]
    fn kitchen_names_in_a_quoted_reason_become_plain_words_only_as_whole_words() {
        let names = [("app-moved", "the new agent"), ("app", "the agent")];
        assert_eq!(
            without_names("app-moved is taken; app's application at app- end", &names),
            "the new agent is taken; the agent's application at app- end"
        );
        assert_eq!(without_names("", &names), "");
        // Only the two agents' own names, as written: ordinary words in a refusal stay.
        let refusal = "Claude Code isn't signed in on App's Mac.";
        assert_eq!(without_names(refusal, &names), refusal);
        // A folder or host named after the agent is left whole; the name ending a sentence is not.
        let folder = "There's no folder /Users/x/projects/app on app.local: ask app.";
        assert_eq!(
            without_names(folder, &names),
            "There's no folder /Users/x/projects/app on app.local: ask the agent."
        );
        assert_eq!(without_names("-- -", &names), "-- -");
    }

    #[test]
    fn a_failed_hire_leaves_the_old_agent_where_it_is() {
        for (says, why) in [
            (
                Ok(Some("Work isn't signed in any more".to_string())),
                "the new agent couldn't start (Work isn't signed in any more)",
            ),
            // The swarm's error may come after the agent started, and isn't shown as is.
            (
                Err("ssh: read timed out".to_string()),
                "the swarm didn't confirm the new agent. Yoke checks for it before trying again.",
            ),
        ] {
            let h = hands(says);
            let e = rehire(&h, &eng_to_work(), &[], &[])
                .unwrap_err()
                .to_string();
            assert!(
                e.contains(&format!("the agent stays paused on \"Main\": {why}")),
                "{e}"
            );
            assert!(!e.contains("ssh"), "{e}");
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
            held_agents(&store, NOW).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        assert_eq!(last_move(&store).unwrap(), None);
        // The banner is told, so it doesn't say Yoke is moving that agent.
        assert_eq!(
            serde_json::to_value(move_state(&store, 85, true, NOW).unwrap()).unwrap(),
            serde_json::json!({"last": null, "held": [{"project": "p", "cook": "eng"}], "switch_at": 85,
                "move_paused": true, "kept": []})
        );
        let f = Failing {
            logged: RefCell::default(),
        };
        assert!(move_next(&f, NOW, "auto").is_err());
        assert_eq!(*f.logged.borrow(), ["failed eng"]);
    }

    #[test]
    fn the_watcher_tries_a_move_that_couldnt_start_again_after_an_hour() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let held = |now| held_agents(&store, now).unwrap();
        let names = |n: &[&str]| -> BTreeSet<(String, String)> {
            n.iter().map(|n| ("p".into(), n.to_string())).collect()
        };
        let eng = eng_to_work();
        let move_of = |cook: &str| Move {
            cook: cook.into(),
            ..eng.clone()
        };
        let fail = |cook: &str, h: FakeHands, at| {
            let error = rehire(&h, &eng, &[], &[]).unwrap_err();
            let steps = h.steps.borrow();
            let tried = steps.first().and_then(|s| s.strip_prefix("hire "));
            log_failed(&store, &move_of(cook), &error, tried, at).unwrap();
        };
        // The new agent couldn't start, or its hire's reply was lost.
        fail("eng", hands(Ok(Some("the Mac is busy".into()))), NOW);
        fail("api", hands(Err("timed out".into())), NOW);
        // The lead's account change failed.
        log_failed(&store, &move_of("sous"), &failed("refused"), None, NOW).unwrap();
        // A handover that couldn't be recorded moved nothing: the new agent stopped again, and
        // the agent is tried again too.
        let prepare = FakeHands {
            prepare_fails: true,
            ..hands(Ok(None))
        };
        fail("ops", prepare, NOW);
        // A handover that went wrong after the old agent stopped, as an earlier Yoke logged it,
        // holds for the person, as do a Move back and an older line that doesn't say to try again.
        let old_handover = BridgeError::Failed(format!(
            "{HANDOFF_PROBLEM}The new agent is ready but Yoke couldn't confirm that the old one stopped. Check both agents before sending their tickets again."
        ));
        log_failed(
            &store,
            &move_of("qa"),
            &old_handover,
            Some("eng-moved"),
            NOW,
        )
        .unwrap();
        log_move(&store, &move_of("back"), "undo", NOW).unwrap();
        log_move(&store, &move_of("old"), "failed", NOW).unwrap();

        let all = ["api", "back", "eng", "old", "ops", "qa", "sous"];
        let for_good = ["back", "old", "qa"];
        assert_eq!(held(NOW + RETRY_AFTER - 1), names(&all));
        assert_eq!(held(NOW + RETRY_AFTER), names(&for_good));
        assert_eq!(held(NOW + 24 * RETRY_AFTER), names(&for_good));
        let state = move_state(&store, 90, true, NOW + 60).unwrap();
        let retry: Vec<_> = state
            .held
            .iter()
            .filter_map(|h| h.retry_at.map(|at| (h.cook.as_str(), at)))
            .collect();
        let at = NOW + RETRY_AFTER;
        assert_eq!(retry, [("api", at), ("eng", at), ("ops", at), ("sous", at)]);
        let check: BTreeSet<_> = state.failures.iter().map(|f| f.cook.as_str()).collect();
        assert_eq!(check, ["qa", "sous"].into());
        // A retry first looks for the new agent the failed hire may have started.
        let tried = |cook| tried_before(&store, "p", cook).unwrap();
        assert_eq!(tried("eng").as_deref(), Some("eng-moved"));
        assert_eq!(tried("api").as_deref(), Some("eng-moved"));
        assert_eq!(tried("ops").as_deref(), Some("eng-moved"));
        assert_eq!(tried("qa"), None);
        assert_eq!(tried("sous"), None);
        // When that agent is running, the retry hires no second one and asks the person to check.
        let started = FakeHands {
            earlier: Some("eng-moved"),
            names: vec!["eng".into(), "eng-moved".into()],
            ..hands(Ok(None))
        };
        let error = rehire(&started, &eng, &[], &[]).unwrap_err();
        assert!(started.steps.borrow().is_empty());
        log_failed(&store, &move_of("api"), &error, None, NOW + 30).unwrap();
        assert!(held(NOW + 24 * RETRY_AFTER).contains(&("p".into(), "api".into())));
        let detail = &move_state(&store, 90, true, NOW + 60).unwrap().failures;
        assert!(detail.iter().any(|f| f.cook == "api"
            && f.detail
                .starts_with("A new agent from Yoke's earlier try may be running.")));
        // That check's own failure, or any later one, keeps the name for the next try.
        assert_eq!(tried("api").as_deref(), Some("eng-moved"));
        let store_error = BridgeError::Store("disk full".into());
        log_failed(&store, &move_of("api"), &store_error, None, NOW + 40).unwrap();
        assert_eq!(tried("api").as_deref(), Some("eng-moved"));
        // When it isn't, the retry goes ahead.
        let absent = FakeHands {
            earlier: Some("eng-moved"),
            ..hands(Ok(None))
        };
        rehire(&absent, &eng, &[], &[]).unwrap();

        // The watcher tries eng again; failing again holds it another hour.
        let mut f = fake(false, false);
        f.held = held(NOW + RETRY_AFTER);
        assert!(matches!(
            move_next(&f, NOW + RETRY_AFTER, "auto").unwrap(),
            Outcome::Moved { moved } if moved.cook == "eng"
        ));
        fail(
            "eng",
            hands(Ok(Some("the Mac is busy".into()))),
            NOW + RETRY_AFTER,
        );
        assert!(held(NOW + 2 * RETRY_AFTER - 1).contains(&("p".into(), "eng".into())));
        assert!(!held(NOW + 2 * RETRY_AFTER).contains(&("p".into(), "eng".into())));
        // Once eng moves, nothing is left to look for.
        log_move(&store, &eng, "auto", NOW + 2 * RETRY_AFTER).unwrap();
        assert_eq!(tried("eng"), None);

        // A line Yoke can't date isn't tried again.
        let text = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        let undated = r#"{"how":"failed","retry":true,"project":"p","cook":"x"}"#;
        std::fs::write(dir.path().join(LOG), format!("{text}{undated}\n")).unwrap();
        assert!(held(NOW + 24 * RETRY_AFTER).contains(&("p".into(), "x".into())));
    }

    /// Nothing has moved when the handover can't be recorded: the new agent stops again, the
    /// old one keeps its work, and there is nothing for the Concierge.
    #[test]
    fn a_handover_that_cant_be_recorded_stops_the_new_agent_and_the_old_one_keeps_its_work() {
        let h = FakeHands {
            prepare_fails: true,
            in_progress_task_assignee: RefCell::new(Some("eng".into())),
            ..hands(Ok(None))
        };
        let BridgeError::Failed(error) =
            rehire(&h, &eng_to_work(), &[], &["t1".into()]).unwrap_err()
        else {
            panic!("expected a failed move");
        };
        assert_eq!(
            error,
            "Yoke couldn't move the agent: the agent stays paused on \"Main\": Yoke couldn't record the handover, so the agent keeps its work."
        );
        assert_eq!(
            *h.steps.borrow(),
            [
                "hire eng-moved",
                "ready? eng-moved",
                "prepare eng-moved",
                "retire eng-moved"
            ]
        );
        assert!(h.tickets.borrow().is_empty());
        assert!(h.concierge.borrow().is_empty());
        assert_eq!(h.in_progress_task_assignee.borrow().as_deref(), Some("eng"));
    }

    /// A move whose old agent wasn't confirmed stopped holds that agent for an hour: the next
    /// watcher pass doesn't hire a second replacement while it may still run.
    #[test]
    fn an_unconfirmed_retirement_holds_the_old_agent_so_the_next_pass_hires_no_second_replacement()
    {
        struct ThroughHands<'a> {
            hands: FakeHands,
            store: &'a Store,
            now: Cell<i64>,
        }
        impl Mover for ThroughHands<'_> {
            fn stopped(&self) -> bool {
                false
            }
            fn held(&self) -> Result<BTreeSet<(String, String)>> {
                held_agents(self.store, self.now.get())
            }
            fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
                // Its retirement failed, so the swarm still lists it, paused.
                Ok((
                    vec![cook("eng", None, Some(SPEND), Some(me()))],
                    vec![
                        acct("claude-default", "Main", Some(100.0)),
                        acct("w", "Work", Some(5.0)),
                    ],
                    Some(me()),
                ))
            }
            fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
                rehire(&self.hands, m, &[], &[]).map(|name| match name {
                    Some(name) => Applied::Moved(Some(name)),
                    None => Applied::Waits,
                })
            }
            fn log(&self, m: &Move, how: &str) -> Result<()> {
                let held = format!("hold {}", m.cook);
                let old_runs = self.hands.steps.borrow().contains(&held);
                log_moved(self.store, m, how, self.now.get(), old_runs)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let t = ThroughHands {
            hands: FakeHands {
                retire_fails: true,
                ..hands(Ok(None))
            },
            store: &store,
            now: Cell::new(NOW),
        };
        let hires = || {
            t.hands
                .steps
                .borrow()
                .iter()
                .filter(|s| s.starts_with("hire "))
                .count()
        };
        assert!(matches!(
            move_next(&t, NOW, "auto").unwrap(),
            Outcome::Moved { .. }
        ));
        assert_eq!(hires(), 1);
        assert_eq!(
            held_agents(&store, NOW).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        t.now.set(NOW + 60);
        assert!(!matches!(
            move_next(&t, NOW + 60, "auto").unwrap(),
            Outcome::Moved { .. }
        ));
        assert_eq!(hires(), 1);
        // Nothing for the person: the Concierge was asked. The banner says when it is tried again.
        let state = move_state(&store, 90, true, NOW + 60).unwrap();
        assert!(state.failures.is_empty());
        assert_eq!(state.last.map(|l| l.moved.cook), Some("eng".to_string()));
        assert_eq!(
            state.held,
            [Held {
                project: "p".into(),
                cook: "eng".into(),
                retry_at: Some(NOW + 60 * 60)
            }]
        );
        assert!(held_agents(&store, NOW + 60 * 60).unwrap().is_empty());
    }

    /// A handover that went through tells the Concierge who replaced whom and what went, as a
    /// notice, naming no login.
    #[test]
    fn a_finished_handover_sends_the_concierge_one_notice_that_names_no_login() {
        let h = FakeHands {
            in_progress_task_assignee: RefCell::new(Some("eng".into())),
            after: r#"{"tickets":[{"id":"now","full_id":"now-full","cook":"eng","status":"interrupted","text":"Fix the build"}],"reports":[{"ticket":"now","cook":"eng","outcome":"interrupted","text":"cook clocked out"}]}"#,
            ..hands(Ok(None))
        };
        let running = Move {
            active: Some("now".into()),
            at_percent: Some(98),
            ..eng_to_work()
        };
        assert_eq!(
            rehire(&h, &running, &[], &["now-full".into()]).unwrap(),
            Some("eng-moved".into())
        );
        let told = h.concierge.borrow();
        assert_eq!(
            *told,
            [(
                "Yoke replaced eng with eng-moved because its Claude login reached 98% of its usage limit. eng-moved got 1 interrupted ticket and 1 task, and was told to check each against its PR and the Board before acting.".to_string(),
                false
            )]
        );
        for word in ["Main", "Work", "@"] {
            assert!(!told[0].0.contains(word), "{word}: {}", told[0].0);
        }
        assert!(!h.steps.borrow().iter().any(|s| s.starts_with("unreached")));
    }

    #[test]
    fn a_failed_task_handover_asks_the_concierge_once_to_see_the_tasks_moved() {
        let h = FakeHands {
            transfer_fails: true,
            ..hands(Ok(None))
        };
        rehire(&h, &eng_to_work(), &[], &[]).unwrap();
        assert_eq!(
            *h.concierge.borrow(),
            [(
                "Yoke replaced eng with eng-moved because its Claude login hit its usage limit. eng-moved got 0 interrupted tickets, and was told to check each against its PR and the Board before acting. Yoke couldn't move eng's open tasks on the Board to eng-moved; eng-moved was asked to take them itself. Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them.".to_string(),
                true
            )]
        );
    }

    /// Even with no ticket seen before the retirement, one may have come in since: a history
    /// that can't be read is the Concierge's to check.
    #[test]
    fn an_unreadable_history_asks_the_concierge_to_check_the_tickets_even_with_none_seen_before() {
        for (pending, ids) in [(vec![], ""), (vec!["t1".to_string()], " (ticket t1)")] {
            let h = FakeHands {
                interrupted_fails: true,
                ..hands(Ok(None))
            };
            rehire(&h, &eng_to_work(), &[], &pending).unwrap();
            assert_eq!(
                *h.concierge.borrow(),
                [(
                    format!("Yoke replaced eng with eng-moved because its Claude login hit its usage limit. eng-moved got 0 interrupted tickets, and was told to check each against its PR and the Board before acting. Yoke couldn't read which of eng's tickets its retirement cut off{ids}, so none went to eng-moved. Check each against its PR and the Board, then hand eng-moved what still needs doing. Tell the person only what needs them."),
                    true
                )]
            );
            // The new agent still gets its brief.
            assert_eq!(h.tickets.borrow().len(), 1);
        }
    }

    #[test]
    fn a_concierge_that_cant_be_asked_is_recorded_but_the_move_stands() {
        let ask = FakeHands {
            concierge_fails: true,
            transfer_fails: true,
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&ask, &eng_to_work(), &[], &[]).unwrap(),
            Some("eng-moved".into())
        );
        assert_eq!(
            ask.steps.borrow().last().map(String::as_str),
            Some("unreached eng-moved")
        );
        // A notice that couldn't go asked nothing of anyone: nothing is recorded.
        let notice = FakeHands {
            concierge_fails: true,
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&notice, &eng_to_work(), &[], &[]).unwrap(),
            Some("eng-moved".into())
        );
        let steps = notice.steps.borrow();
        assert_eq!(steps.last().map(String::as_str), Some("concierge"));
        assert!(
            !steps.iter().any(|s| s.starts_with("unreached")),
            "{steps:?}"
        );
    }

    /// The lead never moves, so a Concierge paused on its own usage limit holds Yoke's note until
    /// the limit resets: the note still goes, and the person hears it waits.
    #[test]
    fn a_concierge_paused_on_its_limit_gets_the_note_and_the_person_hears_it_waits() {
        let ask = FakeHands {
            concierge_paused: true,
            transfer_fails: true,
            ..hands(Ok(None))
        };
        assert_eq!(
            rehire(&ask, &eng_to_work(), &[], &[]).unwrap(),
            Some("eng-moved".into())
        );
        assert_eq!(ask.concierge.borrow().len(), 1);
        assert_eq!(
            ask.steps.borrow().last().map(String::as_str),
            Some("unreached eng-moved (paused)")
        );
        // A notice asks nothing of it: the person isn't told.
        let notice = FakeHands {
            concierge_paused: true,
            ..hands(Ok(None))
        };
        rehire(&notice, &eng_to_work(), &[], &[]).unwrap();
        assert!(
            !notice
                .steps
                .borrow()
                .iter()
                .any(|s| s.starts_with("unreached")),
            "{:?}",
            notice.steps.borrow()
        );

        // A handover a restart cut off: told once, and the person hears it waits.
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log_move_line(
            &store,
            &eng_to_work(),
            HANDOFF_PENDING,
            NOW,
            None,
            Some(Some("eng-moved")),
        )
        .unwrap();
        let stop = crate::stop::Stop::load(store.dir());
        let tries = Cell::new(0);
        let paused = |_: &str, _: &str| {
            tries.set(tries.get() + 1);
            Ok(Told::Paused)
        };
        tell_stalled(&store, &stop, NOW + STALLED_AFTER, &paused).unwrap();
        tell_stalled(&store, &stop, NOW + 3 * STALLED_AFTER, &paused).unwrap();
        assert_eq!(tries.get(), 1);
        let shown = handoff_failures(&store).unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(
            shown[0].detail,
            "Yoke moved this agent but couldn't confirm that all of its work reached the new agent. The Concierge has a note to check, but it was paused when Yoke sent it."
        );
    }

    #[test]
    fn a_ticket_to_a_concierge_paused_on_a_limit_still_goes_and_says_it_waits() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;

        for (sous, want) in [
            (
                format!(r#""state":"paused","paused":"{WINDOW}""#),
                Told::Paused,
            ),
            // Plain status names no reason for a spend-cap pause.
            (r#""state":"paused""#.to_string(), Told::Paused),
            (r#""state":"idle""#.to_string(), Told::Reached),
        ] {
            let rig = Rig::with_status(&format!(
                r#"{{"agents":[{{"name":"sous","role":"sous",{sous}}}],"tickets":[],"reports":[]}}"#
            ));
            let project = rig.project(LOCAL, "chef", "/work/chef");
            assert_eq!(
                tell_concierge(&rig.bridge, &project, "check eng-moved", true).unwrap(),
                want
            );
            assert!(
                rig.calls().iter().any(|c| c[0] == "ticket"),
                "{:?}",
                rig.calls()
            );
        }
    }

    /// The live wiring of both paths: a cut-off handover told to a paused Concierge, and the line
    /// a live handover records for one, each reach the person as the paused line.
    #[test]
    fn a_paused_concierge_reaches_the_person_through_the_live_paths() {
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;

        let rig = Rig::with_status(
            r#"{"agents":[{"name":"sous","role":"sous","state":"paused"}],"tickets":[],"reports":[]}"#,
        );
        let p = rig.project(LOCAL, "chef", rig.dir.path().to_str().unwrap());
        let store = rig.bridge.store();
        let stop = crate::stop::Stop::load(store.dir());
        let m = Move {
            project: p.id.clone(),
            ..eng_to_work()
        };
        log_move_line(
            store,
            &m,
            HANDOFF_PENDING,
            NOW,
            None,
            Some(Some("eng-moved")),
        )
        .unwrap();
        // Through the live telling, without the move lock other tests in this module take.
        tell_stalled(store, &stop, NOW + STALLED_AFTER, &|project, note| {
            tell_of_stalled(&rig.bridge, project, note)
        })
        .unwrap();
        let shown = handoff_failures(store).unwrap();
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert_eq!(
            shown[0].detail,
            "Yoke moved this agent but couldn't confirm that all of its work reached the new agent. The Concierge has a note to check, but it was paused when Yoke sent it."
        );

        let k = rig.bridge.kitchen_of(&p).unwrap();
        let hands = LiveHands {
            b: &rig.bridge,
            cook: "ops",
            project: &p,
            kitchen: &k,
            folder: String::new(),
            profile: crate::agents::Profile::default(),
            to: "work",
            owner: None,
            stop: &stop,
        };
        let ops = Move {
            cook: "ops".into(),
            ..m.clone()
        };
        hands.concierge_unreached(&ops, "ops-moved", true).unwrap();
        let shown = handoff_failures(store).unwrap();
        let ops = shown.iter().find(|f| f.cook == "ops-moved").unwrap();
        assert_eq!(
            ops.detail,
            "Yoke moved this agent but couldn't confirm that all of its work reached the new agent. The Concierge has a note to check, but it was paused when Yoke sent it."
        );
    }

    /// A handover cut off by a restart is told to the Concierge once it has stalled, and never
    /// again: each pass reads the log from disk, as one after a restart does.
    #[test]
    fn a_cut_off_handover_is_told_to_the_concierge_once_even_across_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        let pending = handover_detail(&["t1".into(), "t2".into()]);
        log_move_line(
            &store,
            &m,
            HANDOFF_PENDING,
            NOW,
            Some(&pending),
            Some(Some("eng-moved")),
        )
        .unwrap();
        let stalled = |now| stalled_handovers(&move_log(&store).unwrap(), now);
        assert!(stalled(NOW + STALLED_AFTER - 1).is_empty());
        let found = stalled(NOW + STALLED_AFTER);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0]["cook"], "eng");
        assert_eq!(
            stalled_note(&found[0]),
            "Yoke was replacing eng with eng-moved, because eng's Claude login was at its usage limit, when Yoke stopped part way. It can't tell how much of eng's work reached eng-moved (tickets t1, t2). Check whether eng still runs, and what eng-moved has, against each ticket's PR and the Board; retire eng if it still runs, then hand eng-moved what still needs doing. Tell the person only what needs them."
        );
        // Neither the person nor the banner is asked about it meanwhile.
        assert!(handoff_failures(&store).unwrap().is_empty());

        let stop = crate::stop::Stop::load(store.dir());
        let sent = RefCell::new(Vec::new());
        let tell = |project: &str, note: &str| {
            sent.borrow_mut()
                .push((project.to_string(), note.to_string()));
            Ok(Told::Reached)
        };
        tell_stalled(&store, &stop, NOW + STALLED_AFTER, &tell).unwrap();
        assert_eq!(sent.borrow().len(), 1);
        assert_eq!(sent.borrow()[0].0, "p");
        let log = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        assert!(
            log.lines()
                .last()
                .unwrap()
                .contains(r#""how":"concierge_told""#),
            "{log}"
        );
        tell_stalled(&store, &stop, NOW + 3 * STALLED_AFTER, &tell).unwrap();
        assert_eq!(sent.borrow().len(), 1);
        assert!(stalled(NOW + 3 * STALLED_AFTER).is_empty());
        assert!(handoff_failures(&store).unwrap().is_empty());

        // A told line written by hand hides it the same way.
        let other = tempfile::tempdir().unwrap();
        let other = Store::new(other.path().to_path_buf());
        log_move_line(
            &other,
            &m,
            HANDOFF_PENDING,
            NOW,
            Some(&pending),
            Some(Some("eng-moved")),
        )
        .unwrap();
        append(
            &other,
            &serde_json::json!({"at": NOW + STALLED_AFTER, "how": "concierge_told", "project": "p", "cook": "eng"}),
        )
        .unwrap();
        assert!(stalled_handovers(&move_log(&other).unwrap(), NOW + STALLED_AFTER).is_empty());
    }

    /// The swarm may not be open yet at launch: a Concierge that can't be told yet is tried again,
    /// and the person hears of it only once it has failed for another [`STALLED_AFTER`], or at
    /// once when it never can be told.
    #[test]
    fn an_old_agent_not_confirmed_stopped_is_left_for_the_concierge_without_a_move_hint() {
        assert_eq!(
            StayWhy::Held.words(Some(OLD_UNCONFIRMED), Some(30 * 60)),
            "Yoke replaced it but couldn't confirm it stopped, so it leaves it for the Concierge to check for 30 more minutes"
        );
    }

    #[test]
    fn a_concierge_not_reachable_yet_is_tried_again_before_the_person_hears() {
        let m = eng_to_work();
        let start = |dir: &std::path::Path| {
            let store = Store::new(dir.to_path_buf());
            log_move_line(
                &store,
                &m,
                HANDOFF_PENDING,
                NOW,
                None,
                Some(Some("eng-moved")),
            )
            .unwrap();
            store
        };
        let dir = tempfile::tempdir().unwrap();
        let store = start(dir.path());
        let stop = crate::stop::Stop::load(store.dir());
        let tries = Cell::new(0);
        let not_yet = |_: &str, _: &str| {
            tries.set(tries.get() + 1);
            Err(NotTold::Yet(failed("the swarm isn't open")))
        };
        // Found at a launch long after the handover started: the grace runs from the first try.
        let first = NOW + 10 * STALLED_AFTER;
        tell_stalled(&store, &stop, first, &not_yet).unwrap();
        tell_stalled(&store, &stop, first + STALLED_AFTER - 1, &not_yet).unwrap();
        assert_eq!(tries.get(), 2);
        assert!(handoff_failures(&store).unwrap().is_empty());
        tell_stalled(&store, &stop, first + STALLED_AFTER, &not_yet).unwrap();
        assert_eq!(tries.get(), 3);
        let shown = handoff_failures(&store).unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].cook, "eng");
        assert_eq!(
            shown[0].detail,
            "Yoke moved this agent but couldn't confirm that all of its work reached the new agent, and couldn't tell the Concierge to check."
        );
        // Not tried again.
        tell_stalled(&store, &stop, first + 3 * STALLED_AFTER, &not_yet).unwrap();
        assert_eq!(tries.get(), 3);

        let dir = tempfile::tempdir().unwrap();
        let store = start(dir.path());
        let never = |_: &str, _: &str| Err(NotTold::Never(failed("the swarm has no Concierge")));
        tell_stalled(&store, &stop, NOW + STALLED_AFTER, &never).unwrap();
        assert_eq!(handoff_failures(&store).unwrap().len(), 1);
    }

    /// What the person sees of handovers: nothing for one the Concierge took over, one plain line
    /// for a Concierge Yoke couldn't reach, an earlier Yoke's handover failure said plainly, and
    /// any other failure as it is. No line carries a ticket id.
    #[test]
    fn the_person_sees_one_plain_line_only_when_the_concierge_couldnt_be_told() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let of = |cook: &str| Move {
            cook: cook.into(),
            ..eng_to_work()
        };
        log_move_detail(
            &store,
            &of("eng"),
            HANDOFF_PENDING,
            NOW,
            Some("Check the handover to the new agent. Compare the old agent's interrupted tickets with the new agent's queue before sending them again. Tickets seen before retirement: t1."),
        )
        .unwrap();
        append(
            &store,
            &serde_json::json!({"at": NOW + 600, "how": "concierge_told", "project": "p", "cook": "eng"}),
        )
        .unwrap();
        log_unreached(&store, "p", "ops-moved", "ops", NOW).unwrap();
        log_move_detail(
            &store,
            &of("qa"),
            "failed",
            NOW,
            Some("The new agent is ready but Yoke couldn't confirm that the old one stopped. Check both agents before sending their tickets again."),
        )
        .unwrap();
        log_move_detail(
            &store,
            &of("db"),
            "failed",
            NOW,
            Some("Ticket t9 was queued to the new agent, but Yoke couldn't save its new Chat reference. Check the new agent's queue before sending any remaining tickets."),
        )
        .unwrap();
        log_move_detail(
            &store,
            &of("api"),
            "failed",
            NOW,
            Some("The swarm refused the ticket queue."),
        )
        .unwrap();
        let shown: BTreeMap<_, _> = move_state(&store, 90, true, NOW + 700)
            .unwrap()
            .failures
            .into_iter()
            .map(|f| (f.cook, f.detail))
            .collect();
        let unconfirmed =
            "Yoke couldn't confirm that all of this agent's work reached the new agent.";
        assert_eq!(
            shown,
            [
                ("api".to_string(), "The swarm refused the ticket queue.".to_string()),
                ("db".to_string(), unconfirmed.to_string()),
                (
                    "ops-moved".to_string(),
                    "Yoke moved this agent but couldn't confirm that all of its work reached the new agent, and couldn't tell the Concierge to check.".to_string()
                ),
                ("qa".to_string(), unconfirmed.to_string()),
            ]
            .into()
        );
        for detail in shown.values() {
            assert!(!detail.contains("t1") && !detail.contains("t9"), "{detail}");
        }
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
        fn apply(&self, _m: &Move, _: &str) -> Result<Applied> {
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
        assert!(handoff_text(&m).ends_with(
            "Its tickets may be old: check each against its PR and the Board before acting on it."
        ));
    }

    #[test]
    fn an_unread_login_counts_as_empty_and_agents_spread_over_the_logins_once_each() {
        let mut dup = acct("dup", "Copy", None);
        dup.view.duplicate_of = Some("Full".into());
        let mut accts = vec![
            acct("claude-default", "Main", Some(100.0)),
            acct("a", "Read", Some(5.0)),
            acct("f", "Full", Some(95.0)),
            // The same login as Full, under a second name: no room of its own.
            dup,
            // Unread, but an agent already went there.
            acct("c", "Taken", None),
            acct("b", "Unused", None),
        ];
        let cooks = vec![
            cook("eng", None, Some(WINDOW), Some(me())),
            cook("qa", Some("c"), None, Some(me())),
        ];
        let to = |accts: &[Listed]| pick(&cooks, accts, Some(&me()), NOW).map(|m| m.to);
        assert_eq!(to(&accts).as_deref(), Some("b"));
        accts.retain(|a| a.view.account.id != "b");
        assert_eq!(to(&accts).as_deref(), Some("c"));
        accts.retain(|a| a.view.account.id != "c");
        assert_eq!(to(&accts).as_deref(), Some("a"));
        // With Full signed out, its copy is the one login of the two that answers.
        accts.retain(|a| a.view.account.id != "a");
        assert_eq!(to(&accts), None);
        accts[1].view.logged_in = false;
        assert_eq!(to(&accts).as_deref(), Some("dup"));
    }

    /// Logins as they behave: an agent on one reads its true use, and is paused on its limit when
    /// that is full; a login no agent is on reads nothing. `truth` is each login's (used, reset).
    struct Logins {
        truth: RefCell<BTreeMap<String, (f64, i64)>>,
        on: RefCell<Vec<(String, String)>>,
        kept: BTreeSet<(String, String)>,
        full: RefCell<BTreeMap<String, i64>>,
        moves: RefCell<Vec<String>>,
    }

    impl Logins {
        fn new(truth: &[(&str, f64, i64)], on: &[(&str, &str)]) -> Logins {
            Logins {
                truth: RefCell::new(
                    truth
                        .iter()
                        .map(|(id, u, r)| (id.to_string(), (*u, *r)))
                        .collect(),
                ),
                on: RefCell::new(
                    on.iter()
                        .map(|(c, a)| (c.to_string(), a.to_string()))
                        .collect(),
                ),
                kept: BTreeSet::new(),
                full: RefCell::default(),
                moves: RefCell::default(),
            }
        }
    }

    impl Mover for Logins {
        fn stopped(&self) -> bool {
            false
        }
        fn kept(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.kept.clone())
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
            let truth = self.truth.borrow();
            let on = self.on.borrow();
            let cooks = on
                .iter()
                .map(|(c, id)| {
                    let paused = (truth[id].0 >= 100.0).then_some(WINDOW);
                    let account = (id != "claude-default").then_some(id.as_str());
                    cook(c, account, paused, Some(me()))
                })
                .collect();
            let accts = truth
                .iter()
                .map(|(id, (used, resets))| {
                    let mut a = acct(id, id, None);
                    if on.iter().any(|(_, a)| a == id) {
                        a.view.meter = Some(Meter {
                            windows: vec![Window {
                                name: "7d".into(),
                                used_percent: *used,
                                resets_at: *resets,
                            }],
                            plan: None,
                            as_of: NOW,
                            source: "kitchen",
                        });
                    }
                    a
                })
                .collect();
            Ok((cooks, accts, Some(me())))
        }
        fn full_until(&self) -> Result<BTreeMap<String, i64>> {
            Ok(self.full.borrow().clone())
        }
        fn set_full_until(&self, until: &BTreeMap<String, i64>) -> Result<()> {
            *self.full.borrow_mut() = until.clone();
            Ok(())
        }
        fn apply(&self, m: &Move, _: &str) -> Result<Applied> {
            for (c, id) in self.on.borrow_mut().iter_mut() {
                if *c == m.cook {
                    *id = m.to.clone();
                }
            }
            self.moves
                .borrow_mut()
                .push(format!("{} {}->{}", m.cook, m.from, m.to));
            Ok(Applied::Moved(None))
        }
        fn log(&self, _: &Move, _: &str) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_login_that_refuses_an_agent_on_its_limit_takes_none_until_that_limit_resets() {
        let (day, week) = (NOW + 86_400, NOW + 2 * 86_400);
        // This Mac's login names a new account, but still runs on the old one, whose week is used up.
        let l = Logins::new(
            &[
                ("claude-default", 100.0, week),
                ("w", 100.0, day),
                ("s", 30.0, week),
            ],
            &[("eng", "w"), ("qa", "s")],
        );
        for _ in 0..6 {
            move_next(&l, NOW, "auto").unwrap();
        }
        assert_eq!(
            *l.moves.borrow(),
            vec!["eng w->claude-default", "eng claude-default->s"],
            "each full login is tried once, then left until it resets"
        );
        assert_eq!(
            *l.full.borrow(),
            BTreeMap::from([("claude-default".to_string(), week), ("w".to_string(), day)])
        );

        // Past Work's reset, Spare fills: eng goes back to Work, not to this Mac's login.
        let later = day + 60;
        l.truth
            .borrow_mut()
            .insert("w".into(), (0.0, later + 86_400));
        l.truth.borrow_mut().insert("s".into(), (100.0, week));
        move_next(&l, later, "auto").unwrap();
        assert_eq!(l.moves.borrow().last().unwrap(), "eng s->w");
        assert_eq!(l.full.borrow().get("w"), None);
    }

    #[test]
    fn a_kept_agent_and_the_persons_off_still_win_over_an_unread_login() {
        let mut l = Logins::new(
            &[
                ("claude-default", 100.0, NOW + 86_400),
                ("b", 0.0, NOW + 86_400),
            ],
            &[("eng", "claude-default")],
        );
        l.kept = BTreeSet::from([("p".to_string(), "eng".to_string())]);
        move_next(&l, NOW, "auto").unwrap();
        move_next(&l, NOW, "button").unwrap();
        assert!(l.moves.borrow().is_empty());

        struct Off(Logins);
        impl Mover for Off {
            fn stopped(&self) -> bool {
                false
            }
            fn move_paused(&self) -> Option<bool> {
                Some(false)
            }
            fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
                self.0.read()
            }
            fn apply(&self, m: &Move, how: &str) -> Result<Applied> {
                self.0.apply(m, how)
            }
            fn log(&self, m: &Move, how: &str) -> Result<()> {
                self.0.log(m, how)
            }
        }
        l.kept.clear();
        let off = Off(l);
        move_next(&off, NOW, "auto").unwrap();
        assert!(off.0.moves.borrow().is_empty());
    }

    #[test]
    fn each_macs_full_logins_are_kept_apart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        set_full_until(&store, "", &BTreeMap::from([("a".to_string(), 5)])).unwrap();
        set_full_until(&store, "mini", &BTreeMap::from([("a".to_string(), 9)])).unwrap();
        assert_eq!(full_until(&store, "").unwrap()["a"], 5);
        assert_eq!(full_until(&store, "mini").unwrap()["a"], 9);
        set_full_until(&store, "", &BTreeMap::new()).unwrap();
        assert!(full_until(&store, "").unwrap().is_empty());
        assert_eq!(full_until(&store, "mini").unwrap()["a"], 9);

        // A damaged record can't be read, and the next write replaces it.
        std::fs::write(dir.path().join(FULL_UNTIL), "{not json").unwrap();
        assert!(full_until(&store, "").is_err());
        set_full_until(&store, "", &BTreeMap::from([("a".to_string(), 7)])).unwrap();
        assert_eq!(full_until(&store, "").unwrap()["a"], 7);
    }

    #[test]
    fn a_full_login_stays_full_under_its_other_name() {
        let l = Logins::new(&[], &[]);
        l.set_full_until(&BTreeMap::from([("claude-default".to_string(), NOW + 600)]))
            .unwrap();
        let mut mac = acct("claude-default", "This Mac's Claude login", None);
        mac.view.same_login_as = Some("Personal".into());
        let mut personal = acct("p", "Personal", None);
        personal.view.mac_login = true;
        let mut accts = vec![mac, personal, acct("w", "Work", Some(100.0))];
        let cooks = [cook("eng", Some("w"), Some(WINDOW), Some(me()))];
        remember_limits(&l, &cooks, &mut accts, NOW);
        assert_eq!(pick(&cooks, &accts, Some(&me()), NOW), None);
    }

    #[test]
    fn a_bad_record_of_full_logins_doesnt_stop_a_move() {
        struct Broken(Logins);
        impl Mover for Broken {
            fn stopped(&self) -> bool {
                false
            }
            fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
                self.0.read()
            }
            fn full_until(&self) -> Result<BTreeMap<String, i64>> {
                Err(failed("limit-full-until.json isn't JSON"))
            }
            fn set_full_until(&self, _: &BTreeMap<String, i64>) -> Result<()> {
                Err(failed("the disk is full"))
            }
            fn apply(&self, m: &Move, how: &str) -> Result<Applied> {
                self.0.apply(m, how)
            }
            fn log(&self, m: &Move, how: &str) -> Result<()> {
                self.0.log(m, how)
            }
        }
        let l = Broken(Logins::new(
            &[("w", 100.0, NOW + 86_400), ("s", 10.0, NOW + 86_400)],
            &[("eng", "w")],
        ));
        move_next(&l, NOW, "auto").unwrap();
        assert_eq!(*l.0.moves.borrow(), vec!["eng w->s"]);
    }

    #[test]
    fn an_agent_working_on_a_login_its_old_account_filled_keeps_working() {
        struct Switching(Logins);
        impl Mover for Switching {
            fn stopped(&self) -> bool {
                false
            }
            fn switch_at(&self) -> Option<f64> {
                Some(90.0)
            }
            fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
                self.0.read()
            }
            fn full_until(&self) -> Result<BTreeMap<String, i64>> {
                self.0.full_until()
            }
            fn set_full_until(&self, until: &BTreeMap<String, i64>) -> Result<()> {
                self.0.set_full_until(until)
            }
            fn apply(&self, m: &Move, how: &str) -> Result<Applied> {
                self.0.apply(m, how)
            }
            fn log(&self, m: &Move, how: &str) -> Result<()> {
                self.0.log(m, how)
            }
        }
        let week = NOW + 7 * 86_400;
        // This Mac's login refused an agent on its old account's week, then the person signed it
        // in to another account, where eng now works at 9%.
        let l = Switching(Logins::new(
            &[
                ("claude-default", 9.0, week),
                ("w", 100.0, week),
                ("s", 40.0, week),
            ],
            &[("eng", "claude-default"), ("qa", "w"), ("ops", "s")],
        ));
        l.set_full_until(&BTreeMap::from([("claude-default".to_string(), week)]))
            .unwrap();
        for _ in 0..4 {
            move_next(&l, NOW, "auto").unwrap();
        }
        // Eng keeps working; qa, paused on Work, goes to Spare, not to the remembered login.
        assert_eq!(*l.0.moves.borrow(), vec!["qa w->s"]);

        // With Spare full too, the remembered login still takes nobody.
        l.0.truth.borrow_mut().insert("s".into(), (100.0, week));
        move_next(&l, NOW, "auto").unwrap();
        assert_eq!(*l.0.moves.borrow(), vec!["qa w->s"]);
    }
}
