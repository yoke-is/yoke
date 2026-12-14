//! The agents' own terminal sessions as a Memory source: each cook's screen, read with
//! `kitchen peek --full` for projects the person opted in from Settings, cut down to the lines
//! that are new since the last read, stripped of control codes, the TUI's frame and anything
//! secret-shaped, and appended to a live Sparkle conversation. What Sparkle finds is credited to the agent
//! and the human who owns it (`owners.json`). Everything is kept in plain
//! `memory/sessions-<project>.json`; turning the project off deletes it.

use crate::sparkle::{Api, Moment, RawMoment, Turn, ViewSpeaker};
use crate::store::{read_json, write_json};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Lines kept from the last read, to find where the next read's new lines start.
const ANCHOR: usize = 6;
/// Last lines of the last read that may have changed since and are looked past.
const SKIP: usize = 2;
/// A batch goes once it holds this many lines…
const BATCH_LINES: usize = 40;
/// …or once its oldest line has waited this long.
const BATCH_MS: u64 = 10 * 60 * 1000;
/// Most turns in one batch; one turn is one read's new lines.
const BATCH_TURNS: usize = 100;
/// Most lines one cook may have waiting; older ones go first when a key is missing for long.
const MAX_PENDING_LINES: usize = 400;
/// Most turns sent per project per day (UTC), so a chatty swarm can't run up the bill.
pub const DAY_TURNS: usize = 600;
/// Most moments kept per cook.
const MAX_MOMENTS: usize = 500;
/// Longest text of one turn, in characters.
const MAX_TEXT: usize = 8000;
/// Seconds between turns as sent: Sparkle meters by the turns' span, so each gets a short slot.
const SLOT: f64 = 20.0;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// One read's new lines.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Chunk {
    #[serde(default = "crate::store::new_id")]
    pub id: String,
    /// Epoch ms of the read.
    pub at: u64,
    pub lines: Vec<String>,
}

/// A cook's live conversation, including the stream cursor and acknowledged turn origins.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sent {
    pub conversation: String,
    pub turns: BTreeMap<String, u64>,
    pub owner: Option<String>,
    #[serde(default)]
    pub last_event: Option<String>,
    #[serde(default)]
    pub next_slot: u64,
    #[serde(default)]
    pub added_at: u64,
}

/// A batch checkpointed before delivery. Retries keep its ids and time slots.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Delivery {
    pub chunks: Vec<Chunk>,
    pub slot: u64,
    #[serde(default)]
    pub attempts: u8,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CookLog {
    /// The last lines taken, oldest first.
    #[serde(default)]
    pub seen: Vec<String>,
    /// A final screen line is complete once a later read shows it unchanged.
    #[serde(default)]
    pub tail: Option<String>,
    /// Taken, not yet sent.
    #[serde(default)]
    pub pending: Vec<Chunk>,
    #[serde(default)]
    pub open: Option<Sent>,
    #[serde(default)]
    pub delivery: Option<Delivery>,
    #[serde(default)]
    pub moments: Vec<Moment>,
    /// Its owner when last seen, so a retired cook's last lines are still credited.
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub dropped: usize,
}

/// A project's session log.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Log {
    #[serde(default)]
    pub cooks: BTreeMap<String, CookLog>,
    /// The UTC day (`epoch ms / DAY_MS`) `sent_today` counts.
    #[serde(default)]
    pub day: u64,
    #[serde(default)]
    pub sent_today: usize,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join("memory").join(format!("sessions-{project}.json"))
}

/// The separately opted-in projects for this Memory account (empty on a fresh account).
pub fn projects(dir: &Path) -> Result<Vec<String>, String> {
    read_json(&dir.join("session-projects.json"))
        .map(|p| p.unwrap_or_default())
        .map_err(|_| "Couldn't read agent session sharing settings.".into())
}

pub fn set_enabled(dir: &Path, project: &str, on: bool) -> Result<Vec<String>, String> {
    static SETTINGS_LOCK: Mutex<()> = Mutex::new(());
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut projects = match projects(dir) {
        Ok(projects) => projects,
        Err(_) if !on => Vec::new(),
        Err(e) => return Err(e),
    };
    projects.retain(|id| id != project);
    if on {
        projects.push(project.into());
    }
    write_json(&dir.join("session-projects.json"), &projects)
        .map_err(|_| "Couldn't save agent session sharing settings.")?;
    if !on {
        forget(dir, project);
    }
    Ok(projects)
}

pub fn load(dir: &Path, project: &str) -> Log {
    read_json(&path(dir, project))
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// Forget a project's session log (when it is opted out or removed).
pub fn forget(dir: &Path, project: &str) {
    let _ = std::fs::remove_file(path(dir, project));
}

/// Every moment found in the project's sessions.
pub fn moments(dir: &Path, project: &str) -> Vec<Moment> {
    load(dir, project)
        .cooks
        .into_values()
        .flat_map(|c| c.moments)
        .collect()
}

/// Session moments supplement a successful chat read; they never hide a chat/key error.
/// With chat off, kept sessions remain readable even while a key is missing.
pub fn display(
    chat: Option<crate::sparkle::MemoryState>,
    found: Vec<Moment>,
    has_key: bool,
) -> crate::sparkle::MemoryState {
    use crate::sparkle::MemoryState;
    match chat {
        Some(MemoryState::Ready {
            mut moments,
            missing,
            reading,
        }) => {
            moments.extend(found);
            MemoryState::Ready {
                moments,
                missing,
                reading,
            }
        }
        Some(other) => other,
        None if has_key || !found.is_empty() => MemoryState::Ready {
            moments: found,
            missing: vec![],
            reading: false,
        },
        None => MemoryState::NoKey,
    }
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}

/// A screen line without escape sequences or other control characters.
pub fn plain(line: &str) -> String {
    static ESC: OnceLock<Regex> = OnceLock::new();
    let s = re(
        &ESC,
        r"\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])",
    )
    .replace_all(line, "");
    s.chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect()
}

/// Footer, input-box and tool lines of the agent TUIs: not the agent's own words.
fn chrome(line: &str) -> bool {
    static CHROME: OnceLock<Regex> = OnceLock::new();
    re(
        &CHROME,
        concat!(
            r"(?i)^[❯›>]\s*$",
            r"|^⏵⏵",
            r"|\besc to interrupt\b",
            r"|\? for shortcuts",
            r"|shift\+tab to cycle",
            r"|\bctrl\+[a-z] ",
            r"|⏎ send",
            r"|\d+% context left",
            r"|^[\w.-]+/[\w.-]+ \| [\w-]+ \| (?:[0-9a-f]{6,}|[a-z]+)$",
            r"|^[\w.-]+ \| cooks \d+/\d+ \| unread \d+$",
            r"|\bupdate installed\b|\brestart to update\b",
            r"|^(?:⎿\s*)?Tip: ",
            // A tool's output and a tool call's header: what the agent ran, not what it said.
            r"|^⎿",
            r"|^⏺ [A-Za-z][\w.-]*\(",
        ),
    )
    .is_match(line)
}

/// Secret shapes `report::redact` leaves: other vendors' prefixes and shorter opaque ids.
fn redact_more(line: &str) -> String {
    static PREFIXED: OnceLock<Regex> = OnceLock::new();
    static PEM: OnceLock<Regex> = OnceLock::new();
    static ID: OnceLock<Regex> = OnceLock::new();
    const R: &str = "«redacted»";
    let s = re(
        &PREFIXED,
        r"\b(?:(?:pk|rk)[-_][A-Za-z0-9_-]{12,}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|spk_(?:test|live)_[A-Za-z0-9_-]{8,})",
    )
    .replace_all(line, R);
    let s = re(&PEM, r"-----BEGIN [A-Z ]*PRIVATE KEY-----").replace_all(&s, R);
    re(&ID, r"\b[A-Za-z0-9]{20,}\b")
        .replace_all(&s, |c: &regex::Captures| {
            let t = &c[0];
            let digits = t.bytes().filter(u8::is_ascii_digit).count();
            if digits >= 3 && t.bytes().any(|b| b.is_ascii_alphabetic()) {
                R.to_string()
            } else {
                t.to_string()
            }
        })
        .into()
}

/// The lines of a screen worth sending, in order: plain text, no frame or footer, secrets hidden.
pub fn clean(screen: &[String], home: Option<&str>) -> Vec<String> {
    static RULE: OnceLock<Regex> = OnceLock::new();
    static FRAME: OnceLock<Regex> = OnceLock::new();
    static SPACE: OnceLock<Regex> = OnceLock::new();
    let mut out = Vec::new();
    for raw in screen {
        let raw = plain(raw);
        // A rule, even one with a name drawn into it ("──── app ─").
        if re(&RULE, r"[\u{2500}-\u{259f}]{3,}").is_match(&raw) {
            continue;
        }
        let line = re(&FRAME, r"[\u{2500}-\u{259f}]").replace_all(&raw, " ");
        let line = re(&SPACE, r"\s+").replace_all(&line, " ");
        let line = line.trim();
        if !line.chars().any(char::is_alphanumeric) || chrome(line) {
            continue;
        }
        out.push(redact_more(&crate::report::redact(line, home)));
    }
    out
}

/// The lines of `now` past what `seen` ends with. A read that shares nothing with the last one
/// (a cleared screen, or more scrolled by than the scrollback keeps) is new from its start.
pub fn fresh(seen: &[String], now: &[String]) -> Vec<String> {
    // The longest tail of `seen` found in `now`, latest place first; a single line only when
    // nothing longer matches, since one short line ("Done.") can recur. A last line or two that
    // changed since (a timer, a status line no filter knows) is skipped rather than taken as a
    // cleared screen, which would send the whole screen again.
    for skip in 0..=SKIP.min(seen.len().saturating_sub(1)) {
        let seen = &seen[..seen.len() - skip];
        // Past a changed line, one line alone is too weak a match: it could be an old "Done."
        // on a cleared screen, and everything before it would be lost.
        let least = if skip == 0 { 1 } else { 2 };
        for k in (least..=seen.len().min(ANCHOR)).rev() {
            let tail = &seen[seen.len() - k..];
            if let Some(end) = (k..=now.len())
                .rev()
                .find(|&end| &now[end - k..end] == tail)
            {
                return now[end..].to_vec();
            }
        }
    }
    now.to_vec()
}

/// Take a read of `cook`'s screen at `at`: what's new joins its pending lines. The last line is
/// held back until a later read shows it again, since an agent may still be writing it.
pub fn take(log: &mut CookLog, screen: &[String], at: u64, home: Option<&str>) -> usize {
    let mut now = clean(screen, home);
    let tail = now.last().cloned();
    if tail != log.tail {
        now.pop();
    }
    log.tail = tail;
    let new = fresh(&log.seen, &now);
    if new.is_empty() {
        return 0;
    }
    log.seen = now[now.len().saturating_sub(ANCHOR)..].to_vec();
    let n = new.len();
    let text: Vec<char> = new.join("\n").chars().collect();
    for part in text.chunks(MAX_TEXT) {
        log.pending.push(Chunk {
            id: crate::store::new_id(),
            at,
            lines: part
                .iter()
                .collect::<String>()
                .split('\n')
                .map(String::from)
                .collect(),
        });
    }
    // Over the cap, the oldest lines go.
    let mut total: usize = log.pending.iter().map(|c| c.lines.len()).sum();
    while total > MAX_PENDING_LINES {
        let first = &mut log.pending[0];
        let cut = (total - MAX_PENDING_LINES).min(first.lines.len());
        first.lines.drain(..cut);
        total -= cut;
        log.dropped += cut;
        if first.lines.is_empty() {
            log.pending.remove(0);
        }
    }
    n
}

/// Whether `cook`'s pending lines make a batch at `now`.
fn ready(log: &CookLog, now: u64) -> bool {
    let lines: usize = log.pending.iter().map(|c| c.lines.len()).sum();
    lines >= BATCH_LINES
        || log
            .pending
            .first()
            .is_some_and(|c| now.saturating_sub(c.at) >= BATCH_MS)
}

/// The turns of a batch, `agent:<cook>` speaking each, with each turn's read time by id.
pub fn turns(cook: &str, chunks: &[Chunk]) -> (Vec<Turn>, BTreeMap<String, u64>) {
    let mut times = BTreeMap::new();
    let turns = chunks
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let id = format!("session-{cook}-{}", c.id);
            times.insert(id.clone(), c.at);
            let start = i as f64 * SLOT;
            Turn {
                id,
                is_final: true,
                speaker: format!("agent:{cook}"),
                name: cook.to_string(),
                channel: "remote",
                start,
                end: start + SLOT / 2.0,
                text: c.lines.join("\n"),
            }
        })
        .collect();
    (turns, times)
}

/// Moments from a session batch, at the read time of their first turn, credited to the agent
/// and its owner.
pub fn place(raw: Vec<RawMoment>, cook: &str, sent: &Sent) -> Vec<Moment> {
    let latest = sent.turns.values().copied().max().unwrap_or(0);
    raw.into_iter()
        .map(|m| {
            let at = m
                .turn_ids
                .iter()
                .filter_map(|t| sent.turns.get(t))
                .min()
                .copied()
                .unwrap_or(latest);
            Moment {
                id: m.id,
                kind: m.kind,
                title: m.title,
                text: m.text,
                speaker: ViewSpeaker {
                    key: format!("agent:{cook}"),
                    name: cook.to_string(),
                },
                at,
                turn_ids: m.turn_ids,
                human: sent.owner.clone(),
                message: None,
                session: true,
            }
        })
        .collect()
}

/// The bead a ticket's first line opens with (`yoke-di9.5: …`), if any.
pub fn bead_of(line: &str) -> Option<String> {
    static BEAD: OnceLock<Regex> = OnceLock::new();
    re(&BEAD, r"^\s*([a-z][a-z0-9]*-[a-z0-9]+(?:\.[0-9]+)*):")
        .captures(line)
        .map(|c| c[1].to_string())
}

/// Pause between requests without treating the global stop as withdrawal of consent.
pub const PAUSED: &str = "Agent session sharing is paused while everything is stopped.";

/// Pause while the session's account scope is unavailable (no device epoch, a deletion in
/// flight, another person signed in) without treating it as withdrawal of consent.
pub const SCOPE_PAUSED: &str =
    "Agent session sharing is paused until Memory is available on this device again.";

const TURNED_OFF: &str = "Agent sessions were turned off for this project.";

/// What a round may do with a project's saved session log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Consent and the account scope are current: collect, send and save.
    On,
    /// Consent stands but the scope can't be used now: keep the saved log as it is, write
    /// nothing and send nothing.
    Paused,
    /// Consent was withdrawn: forget the log.
    Off,
}

pub struct WhileRunning<'a> {
    pub api: &'a dyn Api,
    pub running: &'a dyn Fn() -> bool,
    /// The account scope the round started under is still the current one.
    pub current: &'a dyn Fn() -> bool,
}
impl WhileRunning<'_> {
    fn check(&self) -> Result<(), String> {
        if !(self.running)() {
            Err(PAUSED.into())
        } else if !(self.current)() {
            Err(SCOPE_PAUSED.into())
        } else {
            Ok(())
        }
    }
}
impl Api for WhileRunning<'_> {
    fn open(&self, title: &str) -> Result<String, String> {
        self.check()?;
        self.api.open(title)
    }
    fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
        self.check()?;
        self.api.add(id, turns)
    }
    fn follow(
        &self,
        id: &str,
        after: Option<&str>,
        wait: std::time::Duration,
    ) -> Result<crate::sparkle::Followed, String> {
        self.check()?;
        self.api.follow(id, after, wait)
    }
}

/// One agent as a tick sees it.
pub struct Agent {
    pub cook: String,
    /// Its screen with scrollback, or why it couldn't be read.
    pub screen: Result<Vec<String>, String>,
    pub owner: Option<String>,
    /// The bead its ticket is about, for the batch's title.
    pub bead: Option<String>,
}

/// What a tick did.
#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct Tick {
    /// New lines taken from the screens.
    pub lines: usize,
    /// Batches sent to Sparkle.
    pub sent: usize,
    /// Moments that came back.
    pub found: usize,
    /// Delivery reservations today (acknowledged or uncertain), and the cap.
    pub sent_today: usize,
    pub day_cap: usize,
    /// Errors, in words, one per agent or batch that failed.
    pub errors: Vec<String>,
    /// Lines dropped by the local queue cap or an uncertain delivery that cannot recover.
    pub dropped: usize,
}

/// Known pre-send failures and temporary refusals leave the batch queued, without consuming
/// the bounded allowance for requests whose acceptance is unknown.
fn retry_later(e: &str) -> bool {
    e == PAUSED
        || e == SCOPE_PAUSED
        || e == "Sparkle refused the API key. Check it in Settings."
        || e == "Sparkle is busy for this key. Try again in a minute."
        || [
            ureq::ErrorKind::Dns,
            ureq::ErrorKind::ConnectionFailed,
            ureq::ErrorKind::ProxyConnect,
            ureq::ErrorKind::ProxyUnauthorized,
        ]
        .iter()
        .any(|k| e == format!("Couldn't reach Sparkle ({k})."))
}

fn closed(c: &mut CookLog, cook: &str, out: &mut Tick) {
    if c.delivery.as_ref().is_some_and(|d| d.attempts == 0) {
        // Every attempt was definitely refused: these ids have never been accepted.
        let delivery = c.delivery.take().unwrap();
        c.pending.splice(0..0, delivery.chunks);
    } else {
        abandon(c, cook, out);
    }
    c.open = None;
}

/// An ambiguous delivery must never be copied into a fresh conversation and metered twice.
fn abandon(c: &mut CookLog, cook: &str, out: &mut Tick) {
    if let Some(delivery) = c.delivery.take() {
        let n: usize = delivery.chunks.iter().map(|c| c.lines.len()).sum();
        out.dropped += n;
        c.dropped += n;
        out.errors.push(format!("{cook}: {n} queued lines were discarded after an uncertain delivery; they won't be sent again. Future lines can open a new conversation."));
    }
}

/// Turns sent so far on the UTC day of `now`, for a round that couldn't run.
pub fn sent_today(dir: &Path, project: &str, now: u64) -> usize {
    let log = load(dir, project);
    if log.day == now / DAY_MS {
        log.sent_today
    } else {
        0
    }
}

/// One round for a project: take each agent's new lines, send the batches that are ready (with
/// an `api`, so a missing key only collects), and read the batches Sparkle has finished.
/// Nothing is kept once `still_on` says the project was turned off.
#[allow(clippy::too_many_arguments)]
pub fn tick(
    dir: &Path,
    project: &str,
    title: &str,
    agents: &[Agent],
    api: Option<&dyn Api>,
    now: u64,
    home: Option<&str>,
    still_on: crate::sparkle::StillOn,
) -> Result<Tick, String> {
    let scope = || if still_on() { Scope::On } else { Scope::Off };
    tick_in(dir, project, title, agents, api, now, home, &scope)
}

/// [`tick`] where `scope` also tells a pause from a withdrawal: a paused round stops without
/// writing or removing the saved log, so delivery checkpoints survive until it resumes.
#[allow(clippy::too_many_arguments)]
pub fn tick_in(
    dir: &Path,
    project: &str,
    title: &str,
    agents: &[Agent],
    api: Option<&dyn Api>,
    now: u64,
    home: Option<&str>,
    scope: &dyn Fn() -> Scope,
) -> Result<Tick, String> {
    let still_on = || scope() == Scope::On;
    // A paused round still records what its finished requests taught it (a refusal requeued,
    // an acknowledgement), but never recreates a log that a removal or deletion took away.
    let may_write = || match scope() {
        Scope::On => true,
        Scope::Paused => path(dir, project).exists(),
        Scope::Off => false,
    };
    // After a write, whether the round may go on; a withdrawal forgets the log.
    let settle = || match scope() {
        Scope::On => Ok(()),
        Scope::Paused => Err(SCOPE_PAUSED.to_string()),
        Scope::Off => {
            let _ = std::fs::remove_file(path(dir, project));
            Err(TURNED_OFF.to_string())
        }
    };
    // A round that starts paused takes no lines and leaves the saved log as it was.
    if scope() == Scope::Paused {
        return Err(SCOPE_PAUSED.into());
    }
    let reading_key = path(dir, project).to_string_lossy().into_owned();
    let _one = crate::sparkle::Reading::take(&reading_key);
    let mut out = Tick {
        day_cap: DAY_TURNS,
        ..Tick::default()
    };
    // A file that doesn't parse is moved aside, kept for a person to look at, and reading
    // starts over; left in place, it would stop every later round. Any other read failure
    // fails only this round.
    let mut log: Log = match read_json(&path(dir, project)) {
        Ok(l) => l.unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            eprintln!("yoke: agent sessions for {project}: {e}");
            let aside = path(dir, project).with_extension(format!("json.{now}.bad"));
            std::fs::rename(path(dir, project), &aside)
                .map_err(|_| "Couldn't read or set aside the saved agent sessions.".to_string())?;
            out.errors.push(
                "The saved agent sessions couldn't be read, so they were set aside next to the original and reading started over."
                    .into(),
            );
            Log::default()
        }
        Err(e) => {
            return Err(format!(
                "Couldn't read the saved agent sessions ({}).",
                e.kind()
            ))
        }
    };
    if log.day != now / DAY_MS {
        log.day = now / DAY_MS;
        log.sent_today = 0;
    }
    let current: HashSet<&str> = agents.iter().map(|a| a.cook.as_str()).collect();
    for a in agents {
        match &a.screen {
            Ok(screen) => {
                let c = log.cooks.entry(a.cook.clone()).or_default();
                if a.owner.is_some() {
                    c.owner = a.owner.clone();
                }
                let before = c.dropped;
                out.lines += take(c, screen, now, home);
                out.dropped += c.dropped - before;
            }
            Err(e) => out.errors.push(format!("{}: {e}", a.cook)),
        }
    }
    // Persist collection and delivery state before any network request. A restart must not
    // turn an acknowledged read into a fresh turn or forget the conversation it belongs to.
    let keep = |log: &Log| -> Result<(), String> {
        if may_write() {
            write_json(&path(dir, project), log).map_err(|e| e.to_string())?;
        }
        settle()
    };
    keep(&log)?;
    if let Some(api) = api {
        let cooks: Vec<String> = log.cooks.keys().cloned().collect();
        for cook in cooks {
            let c = log.cooks.get_mut(&cook).unwrap();
            if let Some(open) = c.open.as_mut() {
                if !still_on() {
                    break;
                }
                match api.follow(
                    &open.conversation,
                    open.last_event.as_deref(),
                    crate::sparkle::CATCH_UP,
                ) {
                    Ok(got) => {
                        if got.last.is_some() {
                            open.last_event = got.last;
                        }
                        let moments = place(got.moments, &cook, open);
                        for mut m in moments {
                            if m.human.is_none() {
                                m.human = c.owner.clone();
                            }
                            match c.moments.iter_mut().find(|old| old.id == m.id) {
                                Some(old) => *old = m,
                                None => {
                                    c.moments.push(m);
                                    out.found += 1;
                                }
                            }
                        }
                        if got.ended {
                            closed(c, &cook, &mut out);
                        }
                    }
                    Err(e) if e == crate::sparkle::GONE => {
                        closed(c, &cook, &mut out);
                    }
                    Err(e) => out.errors.push(format!("{cook}: {e}")),
                }
            }
            // Never move an uncertain delivery to another conversation: its first add may
            // have succeeded before the connection broke. Retry there with the same ids.
            if c.delivery.is_none()
                && c.open
                    .as_ref()
                    .is_some_and(|o| now.saturating_sub(o.added_at) > 55 * 60 * 1000)
            {
                c.open = None;
            }
            let cut = c.moments.len().saturating_sub(MAX_MOMENTS);
            c.moments.drain(..cut);
            if c.delivery.is_none() {
                if !ready(c, now) {
                    keep(&log)?;
                    continue;
                }
                let n = c
                    .pending
                    .len()
                    .min(BATCH_TURNS)
                    .min(DAY_TURNS.saturating_sub(log.sent_today));
                if n == 0 {
                    keep(&log)?;
                    continue;
                }
                if !still_on() {
                    break;
                }
                if c.open.is_none() {
                    let bead = agents
                        .iter()
                        .find(|a| a.cook == cook)
                        .and_then(|a| a.bead.as_deref());
                    let name = match bead {
                        Some(b) => format!("{title} · {cook} · {b}"),
                        None => format!("{title} · {cook}"),
                    };
                    match api.open(&name) {
                        Ok(conversation) => {
                            c.open = Some(Sent {
                                conversation,
                                turns: BTreeMap::new(),
                                owner: c.owner.clone(),
                                last_event: None,
                                next_slot: 0,
                                added_at: now,
                            })
                        }
                        Err(e) => {
                            out.errors.push(format!("{cook}: {e}"));
                            keep(&log)?;
                            continue;
                        }
                    }
                }
                let slot = c.open.as_ref().unwrap().next_slot;
                c.delivery = Some(Delivery {
                    chunks: c.pending.drain(..n).collect(),
                    slot,
                    attempts: 0,
                });
                // Reserve the budget once, including uncertain requests. A retry cannot
                // spend another day's allowance or repeatedly consume this one's.
                log.sent_today += n;
                keep(&log)?;
            }
            let c = log.cooks.get_mut(&cook).unwrap();
            if c.delivery.as_ref().is_some_and(|d| d.attempts >= 3) {
                abandon(c, &cook, &mut out);
                c.open = None;
                keep(&log)?;
                continue;
            }
            c.delivery.as_mut().unwrap().attempts += 1;
            keep(&log)?;
            let c = log.cooks.get_mut(&cook).unwrap();
            let delivery = c.delivery.as_ref().unwrap();
            let open = c.open.as_ref().unwrap();
            let (mut batch, times) = turns(&cook, &delivery.chunks);
            for t in &mut batch {
                t.start += delivery.slot as f64 * SLOT;
                t.end += delivery.slot as f64 * SLOT;
            }
            if !still_on() {
                break;
            }
            match api.add(&open.conversation, &batch) {
                Ok(()) => {
                    let c = log.cooks.get_mut(&cook).unwrap();
                    let open = c.open.as_mut().unwrap();
                    open.turns.extend(times);
                    open.next_slot += batch.len() as u64;
                    open.added_at = now;
                    c.delivery = None;
                    out.sent += 1;
                    keep(&log)?;
                    let c = log.cooks.get_mut(&cook).unwrap();
                    let open = c.open.as_mut().unwrap();
                    if !still_on() {
                        break;
                    }
                    match api.follow(
                        &open.conversation,
                        open.last_event.as_deref(),
                        crate::sparkle::WAIT,
                    ) {
                        Ok(got) => {
                            if got.last.is_some() {
                                open.last_event = got.last;
                            }
                            for m in place(got.moments, &cook, open) {
                                match c.moments.iter_mut().find(|old| old.id == m.id) {
                                    Some(old) => *old = m,
                                    None => {
                                        c.moments.push(m);
                                        out.found += 1;
                                    }
                                }
                            }
                            if got.ended {
                                c.open = None;
                            }
                        }
                        Err(e) => out.errors.push(format!("{cook}: {e}")),
                    }
                }
                Err(e) => {
                    out.errors.push(format!("{cook}: {e}"));
                    let c = log.cooks.get_mut(&cook).unwrap();
                    if retry_later(&e) {
                        c.delivery.as_mut().unwrap().attempts -= 1;
                    } else if c.delivery.as_ref().is_some_and(|d| d.attempts >= 3) {
                        abandon(c, &cook, &mut out);
                        c.open = None;
                    }
                }
            }
            let c = log.cooks.get_mut(&cook).unwrap();
            let cut = c.moments.len().saturating_sub(MAX_MOMENTS);
            c.moments.drain(..cut);
            keep(&log)?;
        }
    }
    // Retired cooks with nothing left to send or read keep only what was found.
    log.cooks.retain(|cook, c| {
        current.contains(cook.as_str())
            || !(c.pending.is_empty()
                && c.open.is_none()
                && c.delivery.is_none()
                && c.moments.is_empty()
                && c.dropped == 0)
    });
    out.sent_today = log.sent_today;
    out.dropped = log.cooks.values().map(|c| c.dropped).sum();
    if may_write() {
        write_json(&path(dir, project), &log).map_err(|e| e.to_string())?;
    }
    settle()?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sparkle::Speaker;
    use std::cell::RefCell;

    fn lines(s: &[&str]) -> Vec<String> {
        s.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn clean_drops_escapes_frame_footer_and_tool_output() {
        let screen = lines(&[
            "\x1b[1m\x1b[32m⏺ I'll ship the panel first.\x1b[0m",
            "╭──────────────────────────╮",
            "│ ❯                        │",
            "⏺ Bash(npm test)",
            "  ⎿  1060 passed",
            "⏵⏵ auto mode on (shift+tab to cycle)",
            "\x1b]0;title\x07Decided: keep the 20 s slots.",
        ]);
        assert_eq!(
            clean(&screen, None),
            lines(&[
                "⏺ I'll ship the panel first.",
                "Decided: keep the 20 s slots."
            ])
        );
    }

    #[test]
    fn clean_hides_secret_shaped_strings() {
        let screen = lines(&[
            "export ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnop1234",
            "token: ghp_ABCDEFGHIJKLMNOPQRSTUVWX12",
            "key spk_live_abcdef123456 and AIzaSyA1234567890abcdefghijklmnopqrstu",
            "vault id 4fj3k2l9x8c7v6b5n4m3q2",
            "read /Users/pat/src/notes.md",
        ]);
        let out = clean(&screen, Some("/Users/pat")).join("\n");
        for secret in [
            "sk-ant",
            "ghp_",
            "spk_live",
            "AIza",
            "4fj3k2l9x8c7v6b5n4m3q2",
            "/Users/pat",
        ] {
            assert!(!out.contains(secret), "{secret} left in:\n{out}");
        }
        assert!(out.contains("~/src/notes.md"));
    }

    #[test]
    fn fresh_takes_only_what_follows_the_last_read() {
        let seen = lines(&["a", "b", "c"]);
        assert_eq!(
            fresh(&seen, &lines(&["b", "c", "d", "e"])),
            lines(&["d", "e"])
        );
        // Nothing new.
        assert!(fresh(&seen, &lines(&["a", "b", "c"])).is_empty());
        // Scrolled past everything seen, or cleared: all of it is new.
        assert_eq!(fresh(&seen, &lines(&["x", "y"])), lines(&["x", "y"]));
        // A line that recurs ("c") matches at its latest place after the longer tail.
        assert_eq!(
            fresh(&seen, &lines(&["a", "b", "c", "q", "c", "r"])),
            lines(&["q", "c", "r"])
        );
    }

    #[test]
    fn fresh_looks_past_a_last_line_that_changed() {
        // A timer line the filters don't know ticked between reads.
        let seen = lines(&["a", "b", "c", "Working 12s"]);
        let now = lines(&["a", "b", "c", "Working 71s", "d"]);
        assert_eq!(fresh(&seen, &now), lines(&["Working 71s", "d"]));
    }

    #[test]
    fn clean_hides_assigned_passwords() {
        let out = clean(
            &lines(&["password: hunter2hunter2", "DB_PASSWORD=s3cret!"]),
            None,
        )
        .join("\n");
        assert!(!out.contains("hunter2") && !out.contains("s3cret"), "{out}");
    }

    #[test]
    fn take_keeps_only_the_newest_lines_past_the_cap() {
        let mut log = CookLog::default();
        take(&mut log, &many(MAX_PENDING_LINES + 51), 1, None);
        let kept: Vec<_> = log.pending.iter().flat_map(|c| c.lines.clone()).collect();
        assert_eq!(kept.len(), MAX_PENDING_LINES);
        assert_eq!(kept[0], "line 50");
    }

    #[test]
    fn take_holds_the_last_line_until_it_settles() {
        let mut log = CookLog::default();
        assert_eq!(take(&mut log, &lines(&["one", "two", "thr"]), 1, None), 2);
        assert_eq!(
            take(&mut log, &lines(&["one", "two", "three", "four"]), 2, None),
            1
        );
        let sent: Vec<_> = log.pending.iter().flat_map(|c| c.lines.clone()).collect();
        assert_eq!(sent, lines(&["one", "two", "three"]));
        // The unchanged final line is complete on the next read, and then goes once.
        assert_eq!(
            take(&mut log, &lines(&["one", "two", "three", "four"]), 3, None),
            1
        );
        assert_eq!(
            take(&mut log, &lines(&["one", "two", "three", "four"]), 4, None),
            0
        );
        assert_eq!(log.pending.last().unwrap().lines, lines(&["four"]));
    }

    #[test]
    fn bead_of_reads_the_ticket_prefix() {
        assert_eq!(
            bead_of("yoke-di9.5: sessions to Sparkle").as_deref(),
            Some("yoke-di9.5")
        );
        assert_eq!(bead_of("Fix the board"), None);
    }

    struct Fake {
        imports: RefCell<Vec<(String, Vec<Turn>)>>,
        done: bool,
    }

    impl Api for Fake {
        fn open(&self, title: &str) -> Result<String, String> {
            self.imports
                .borrow_mut()
                .push((title.to_string(), Vec::new()));
            Ok(format!("cnv_{}", self.imports.borrow().len()))
        }
        fn add(&self, _: &str, turns: &[Turn]) -> Result<(), String> {
            self.imports
                .borrow_mut()
                .last_mut()
                .unwrap()
                .1
                .extend_from_slice(turns);
            Ok(())
        }
        fn follow(
            &self,
            _: &str,
            _: Option<&str>,
            _: std::time::Duration,
        ) -> Result<crate::sparkle::Followed, String> {
            Ok(crate::sparkle::Followed {
                moments: if self.done {
                    vec![RawMoment {
                        id: "mom_1".into(),
                        kind: "decision".into(),
                        title: None,
                        text: "Keep the 20 s slots".into(),
                        speaker: Speaker {
                            key: "agent:eng1".into(),
                            name: None,
                        },
                        turn_ids: vec![],
                    }]
                } else {
                    Vec::new()
                },
                last: Some("evt_1".into()),
                ended: self.done,
            })
        }
    }

    fn agent(screen: Vec<String>, owner: Option<&str>) -> Agent {
        Agent {
            cook: "eng1".into(),
            screen: Ok(screen),
            owner: owner.map(String::from),
            bead: Some("yoke-di9.5".into()),
        }
    }

    fn many(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("line {i}")).collect()
    }

    #[test]
    fn a_full_batch_goes_and_its_moments_credit_the_agent_and_owner() {
        let dir = tempfile::tempdir().unwrap();
        let api = Fake {
            imports: RefCell::new(Vec::new()),
            done: false,
        };
        let on = || true;
        // A short read waits for more.
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(5), Some("DROdio"))],
            Some(&api),
            1_000,
            None,
            &on,
        )
        .unwrap();
        assert_eq!((t.lines, t.sent), (4, 0));
        // Enough lines: one batch, one turn per read, spoken by the agent.
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), Some("DROdio"))],
            Some(&api),
            2_000,
            None,
            &on,
        )
        .unwrap();
        assert_eq!(t.sent, 1);
        {
            let imports = api.imports.borrow();
            let (title, turns) = &imports[0];
            assert_eq!(title, "Yoke · eng1 · yoke-di9.5");
            assert_eq!(turns.len(), 2);
            assert!(turns.iter().all(|t| t.speaker == "agent:eng1"));
            assert!(turns[1].text.starts_with("line 4\n"));
        }
        assert!(load(dir.path(), "p1").cooks["eng1"].pending.is_empty());
        // Sparkle finishes: the moment is the agent's, credited to its owner, at the read's time.
        let done = Fake {
            imports: RefCell::new(Vec::new()),
            done: true,
        };
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), Some("DROdio"))],
            Some(&done),
            3_000,
            None,
            &on,
        )
        .unwrap();
        assert_eq!(t.found, 1);
        let m = &moments(dir.path(), "p1")[0];
        assert_eq!(m.speaker.key, "agent:eng1");
        assert_eq!(m.human.as_deref(), Some("DROdio"));
        assert!(m.session);
        assert_eq!(m.at, 2_000);
    }

    #[derive(Default)]
    struct LiveFake {
        opens: std::cell::Cell<usize>,
        adds: RefCell<Vec<(String, serde_json::Value)>>,
        follows: RefCell<Vec<(String, Option<String>)>>,
        fail_add: std::cell::Cell<bool>,
        refuse: RefCell<Option<String>>,
        fail_follow: std::cell::Cell<bool>,
        ended: std::cell::Cell<bool>,
        gone: std::cell::Cell<bool>,
    }

    impl Api for LiveFake {
        fn open(&self, _: &str) -> Result<String, String> {
            self.opens.set(self.opens.get() + 1);
            Ok(format!("cnv_{}", self.opens.get()))
        }
        fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
            self.adds
                .borrow_mut()
                .push((id.into(), serde_json::to_value(turns).unwrap()));
            if let Some(error) = self.refuse.borrow().as_ref() {
                return Err(error.clone());
            }
            if self.fail_add.replace(false) {
                Err("connection lost after acceptance".into())
            } else {
                Ok(())
            }
        }
        fn follow(
            &self,
            id: &str,
            after: Option<&str>,
            _: std::time::Duration,
        ) -> Result<crate::sparkle::Followed, String> {
            self.follows
                .borrow_mut()
                .push((id.into(), after.map(String::from)));
            if self.gone.replace(false) {
                return Err(crate::sparkle::GONE.into());
            }
            if self.fail_follow.replace(false) {
                return Err("stream unavailable".into());
            }
            Ok(crate::sparkle::Followed {
                moments: vec![],
                last: Some("evt_9".into()),
                ended: self.ended.replace(false),
            })
        }
    }

    fn round(dir: &Path, api: &dyn Api, n: usize, now: u64) -> Tick {
        tick(
            dir,
            "p1",
            "Yoke",
            &[agent(many(n), Some("DROdio"))],
            Some(api),
            now,
            None,
            &|| true,
        )
        .unwrap()
    }

    #[test]
    fn restart_resumes_the_stream_and_only_appends_unseen_reads() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        assert_eq!(round(dir.path(), &api, 60, 1000).sent, 1);
        let first = load(dir.path(), "p1");
        assert_eq!(
            first.cooks["eng1"]
                .open
                .as_ref()
                .unwrap()
                .last_event
                .as_deref(),
            Some("evt_9")
        );
        assert_eq!(round(dir.path(), &api, 60, 2000).sent, 0);
        assert_eq!(
            api.adds.borrow().len(),
            1,
            "acknowledged turns stay acknowledged after reload"
        );
        assert_eq!(
            api.follows.borrow().last().unwrap().1.as_deref(),
            Some("evt_9")
        );
        assert_eq!(round(dir.path(), &api, 110, 3000).sent, 1);
        assert_eq!(api.opens.get(), 1);
        let adds = api.adds.borrow();
        assert_eq!(adds[0].0, adds[1].0);
        assert_ne!(adds[0].1[0]["id"], adds[1].1[0]["id"]);
        assert_eq!(adds[0].1[0]["start"], 0.0);
        assert_eq!(adds[1].1[0]["start"], 20.0);
        let text = adds[1]
            .1
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["text"].as_str().unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.starts_with("line 59\n"));
    }

    #[test]
    fn an_uncertain_add_retries_the_checkpointed_ids_and_slots_once() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        api.fail_add.set(true);
        assert_eq!(round(dir.path(), &api, 60, 1000).sent, 0);
        assert!(load(dir.path(), "p1").cooks["eng1"].delivery.is_some());
        assert_eq!(round(dir.path(), &api, 60, 2000).sent, 1);
        assert_eq!(api.opens.get(), 1);
        assert_eq!(api.adds.borrow()[0], api.adds.borrow()[1]);
        assert_eq!(load(dir.path(), "p1").sent_today, 1);
        assert_eq!(round(dir.path(), &api, 60, 3000).sent, 0);
        assert_eq!(api.adds.borrow().len(), 2);
    }

    #[test]
    fn stream_failure_never_replays_acknowledged_turns() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        api.fail_follow.set(true);
        let t = round(dir.path(), &api, 60, 1000);
        assert_eq!(t.sent, 1);
        assert_eq!(t.errors, ["eng1: stream unavailable"]);
        round(dir.path(), &api, 60, 2000);
        assert_eq!(api.adds.borrow().len(), 1);
    }

    #[test]
    fn ended_or_missing_streams_open_a_new_conversation_only_for_new_reads() {
        for gone in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let api = LiveFake::default();
            round(dir.path(), &api, 60, 1000);
            api.gone.set(gone);
            api.ended.set(!gone);
            round(dir.path(), &api, 60, 2000);
            assert_eq!(api.adds.borrow().len(), 1);
            assert!(load(dir.path(), "p1").cooks["eng1"].open.is_none());
            round(dir.path(), &api, 110, 3000);
            assert_eq!(api.opens.get(), 2);
            let adds = api.adds.borrow();
            assert_ne!(adds[0].0, adds[1].0);
            assert_ne!(adds[0].1[0]["id"], adds[1].1[0]["id"]);
            assert_eq!(adds[1].1[0]["start"], 0.0);
        }
    }

    #[test]
    fn session_consent_and_kept_turns_are_separate_for_each_account() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("user_a");
        let b = dir.path().join("user_b");
        assert!(projects(&a).unwrap().is_empty());
        set_enabled(&a, "p1", true).unwrap();
        assert_eq!(projects(&a).unwrap(), ["p1"]);
        assert!(projects(&b).unwrap().is_empty());
        round(&a, &LiveFake::default(), 60, 1000);
        assert!(load(&b, "p1").cooks.is_empty());
        set_enabled(&a, "p1", false).unwrap();
        assert!(projects(&a).unwrap().is_empty());
        assert!(!path(&a, "p1").exists());
        assert!(projects(&b).unwrap().is_empty());
    }

    #[test]
    fn a_lost_uncertain_delivery_is_discarded_instead_of_wedging_future_reads() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        api.fail_add.set(true);
        round(dir.path(), &api, 60, 1000);
        api.gone.set(true);
        let t = round(dir.path(), &api, 60, 2000);
        assert_eq!(t.dropped, 59);
        assert!(t.errors.iter().any(|e| e.contains("discarded")));
        assert!(load(dir.path(), "p1").cooks["eng1"].delivery.is_none());
        round(dir.path(), &api, 110, 3000);
        assert_eq!(api.opens.get(), 2);
        let adds = api.adds.borrow();
        let text = adds[1]
            .1
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["text"].as_str().unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.starts_with("line 59\n"));
        assert_ne!(adds[0].1[0]["id"], adds[1].1[0]["id"]);
    }

    #[test]
    fn uncertain_delivery_is_bounded_to_three_attempts() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        for now in 1000..1003 {
            api.fail_add.set(true);
            round(dir.path(), &api, 60, now);
        }
        assert!(load(dir.path(), "p1").cooks["eng1"].delivery.is_none());
        assert_eq!(round(dir.path(), &api, 60, 2000).dropped, 59);
        assert_eq!(api.adds.borrow().len(), 3);
        round(dir.path(), &api, 110, 3000);
        assert_eq!(api.opens.get(), 2);
    }

    #[test]
    fn a_long_read_is_split_without_silently_truncating_its_tail() {
        let mut log = CookLog::default();
        let screen = vec![
            "Small first line".into(),
            "long prose words ".repeat(1000),
            "held".into(),
        ];
        let expected = clean(&screen[..2], None).join("\n");
        take(&mut log, &screen, 1, None);
        assert!(log.pending.len() > 1);
        let (batch, _) = turns("eng1", &log.pending);
        assert!(batch.iter().all(|t| t.text.chars().count() <= MAX_TEXT));
        assert_eq!(
            batch.iter().map(|t| t.text.as_str()).collect::<String>(),
            expected
        );
    }

    #[test]
    fn opting_out_does_not_wait_for_a_slow_stream_or_leave_a_checkpoint() {
        struct OptOut(std::path::PathBuf);
        impl Api for OptOut {
            fn open(&self, _: &str) -> Result<String, String> {
                Ok("cnv_1".into())
            }
            fn add(&self, _: &str, _: &[Turn]) -> Result<(), String> {
                Ok(())
            }
            fn follow(
                &self,
                _: &str,
                _: Option<&str>,
                _: std::time::Duration,
            ) -> Result<crate::sparkle::Followed, String> {
                let dir = self.0.clone();
                let (send, receive) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    send.send(set_enabled(&dir, "p1", false)).ok();
                });
                receive
                    .recv_timeout(std::time::Duration::from_secs(1))
                    .expect("opt-out must not wait for HTTP")
                    .unwrap();
                Ok(crate::sparkle::Followed::default())
            }
        }
        let dir = tempfile::tempdir().unwrap();
        set_enabled(dir.path(), "p1", true).unwrap();
        let api = OptOut(dir.path().to_path_buf());
        let on = || projects(dir.path()).unwrap().contains(&"p1".into());
        let result = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), None)],
            Some(&api),
            1,
            None,
            &on,
        );
        assert!(result.is_err());
        assert!(!path(dir.path(), "p1").exists());
    }

    #[test]
    fn a_paused_scope_keeps_the_saved_log_untouched_and_sends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        round(dir.path(), &api, 60, 1000);
        let before = std::fs::read(path(dir.path(), "p1")).unwrap();
        let r = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(110), Some("DROdio"))],
            Some(&api),
            2000,
            None,
            &|| Scope::Paused,
        );
        assert_eq!(r.unwrap_err(), SCOPE_PAUSED);
        assert_eq!(std::fs::read(path(dir.path(), "p1")).unwrap(), before);
        assert_eq!(api.adds.borrow().len(), 1);
        assert_eq!(api.follows.borrow().len(), 1);
        // Resuming continues from the same checkpoint.
        assert!(round(dir.path(), &api, 110, 3000).lines > 0);
        let r = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &[],
            Some(&api),
            4000,
            None,
            &|| Scope::Off,
        );
        assert!(r.is_err());
        assert!(!path(dir.path(), "p1").exists());
    }

    #[test]
    fn a_scope_that_pauses_mid_round_keeps_its_checkpoints_and_resumes_from_them() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        round(dir.path(), &api, 60, 1000);
        // The scope goes away just as the add is about to go out: the request is refused
        // locally, and the same signal stops the round from going on.
        let paused = std::cell::Cell::new(false);
        let scope = || {
            if paused.get() {
                Scope::Paused
            } else {
                Scope::On
            }
        };
        // The round's first request catches up on the open conversation; its second is the add.
        let requests = std::cell::Cell::new(0);
        let current = || {
            requests.set(requests.get() + 1);
            paused.set(requests.get() >= 2);
            !paused.get()
        };
        let guard = WhileRunning {
            api: &api,
            running: &|| true,
            current: &current,
        };
        let agents = [agent(many(110), Some("DROdio"))];
        let r = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &agents,
            Some(&guard),
            2000,
            None,
            &scope,
        );
        assert_eq!(r.unwrap_err(), SCOPE_PAUSED);
        assert_eq!(api.adds.borrow().len(), 1);
        let saved = load(dir.path(), "p1");
        let c = &saved.cooks["eng1"];
        // The locally refused add doesn't count as an attempt; its reservation stays.
        assert_eq!(
            c.delivery.as_ref().map(|d| d.attempts),
            Some(0),
            "{saved:?}"
        );
        assert_eq!(saved.sent_today, 2);
        let t = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &agents,
            Some(&api),
            3000,
            None,
            &|| Scope::On,
        )
        .unwrap();
        assert_eq!(t.sent, 1);
        assert_eq!(api.adds.borrow().len(), 2);
        assert_eq!(load(dir.path(), "p1").sent_today, 2);
    }

    #[test]
    fn a_round_that_pauses_after_its_log_was_removed_never_recreates_it() {
        struct Removes<'a>(&'a LiveFake, std::path::PathBuf, &'a std::cell::Cell<bool>);
        impl Api for Removes<'_> {
            fn open(&self, t: &str) -> Result<String, String> {
                self.0.open(t)
            }
            fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
                // Device removal lands while the add is in flight.
                std::fs::remove_file(&self.1).unwrap();
                self.2.set(true);
                self.0.add(id, turns)
            }
            fn follow(
                &self,
                id: &str,
                after: Option<&str>,
                wait: std::time::Duration,
            ) -> Result<crate::sparkle::Followed, String> {
                self.0.follow(id, after, wait)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        let paused = std::cell::Cell::new(false);
        let removes = Removes(&api, path(dir.path(), "p1"), &paused);
        let scope = || {
            if paused.get() {
                Scope::Paused
            } else {
                Scope::On
            }
        };
        let agents = [agent(many(60), Some("DROdio"))];
        let r = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &agents,
            Some(&removes),
            1000,
            None,
            &scope,
        );
        assert_eq!(r.unwrap_err(), SCOPE_PAUSED);
        assert_eq!(api.adds.borrow().len(), 1);
        assert!(!path(dir.path(), "p1").exists());
    }

    #[test]
    fn a_round_that_starts_paused_takes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let r = tick_in(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), Some("DROdio"))],
            None,
            1000,
            None,
            &|| Scope::Paused,
        );
        assert_eq!(r.unwrap_err(), SCOPE_PAUSED);
        assert!(!path(dir.path(), "p1").exists());
    }

    #[test]
    fn a_global_stop_prevents_requests_and_keeps_local_state() {
        let dir = tempfile::tempdir().unwrap();
        let api = LiveFake::default();
        round(dir.path(), &api, 60, 1000);
        let guard = WhileRunning {
            api: &api,
            running: &|| false,
            current: &|| true,
        };
        round(dir.path(), &guard, 110, 2000);
        assert_eq!(api.adds.borrow().len(), 1);
        assert_eq!(api.follows.borrow().len(), 1);
        assert!(path(dir.path(), "p1").exists());
        assert!(
            !load(dir.path(), "p1").cooks["eng1"].pending.is_empty()
                || load(dir.path(), "p1").cooks["eng1"].delivery.is_some()
        );
    }

    #[test]
    fn session_display_preserves_chat_status_and_only_supplements_ready_results() {
        use crate::sparkle::MemoryState;
        let dir = tempfile::tempdir().unwrap();
        let api = Fake {
            imports: RefCell::new(vec![]),
            done: true,
        };
        round(dir.path(), &api, 60, 1000);
        let found = moments(dir.path(), "p1");
        assert_eq!(found.len(), 1);
        let ready = MemoryState::Ready {
            moments: found.clone(),
            missing: vec!["memory".into()],
            reading: true,
        };
        match display(Some(ready), found.clone(), true) {
            MemoryState::Ready {
                moments,
                missing,
                reading,
            } => {
                assert_eq!(moments.len(), 2);
                assert_eq!(missing, ["memory"]);
                assert!(reading);
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            display(Some(MemoryState::NoKey), found.clone(), false),
            MemoryState::NoKey
        ));
        assert!(matches!(
            display(
                Some(MemoryState::Error {
                    message: "chat unavailable".into()
                }),
                found.clone(),
                true
            ),
            MemoryState::Error { .. }
        ));
        assert!(
            matches!(display(None, found.clone(), false), MemoryState::Ready { moments, reading: false, .. } if moments == found)
        );
        assert!(matches!(display(None, vec![], false), MemoryState::NoKey));
        assert!(
            matches!(display(None, vec![], true), MemoryState::Ready { moments, .. } if moments.is_empty())
        );
    }

    #[test]
    fn definite_failures_keep_the_batch_until_it_can_be_sent_without_replaying_an_accepted_turn() {
        for error in [
            PAUSED,
            "Couldn't reach Sparkle (Dns Failed).",
            "Couldn't reach Sparkle (Connection Failed).",
            "Sparkle refused the API key. Check it in Settings.",
            "Sparkle is busy for this key. Try again in a minute.",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let api = LiveFake::default();
            *api.refuse.borrow_mut() = Some(error.into());
            for now in 1000..1005 {
                assert_eq!(round(dir.path(), &api, 60, now).dropped, 0);
            }
            let saved = load(dir.path(), "p1");
            assert_eq!(
                saved.cooks["eng1"].delivery.as_ref().unwrap().attempts,
                0,
                "{error}"
            );
            assert_eq!(saved.sent_today, 1);
            *api.refuse.borrow_mut() = None;
            api.gone.set(true);
            let t = round(dir.path(), &api, 60, 2000);
            assert_eq!(t.dropped, 0);
            assert_eq!(t.sent, 1);
            assert_eq!(api.opens.get(), 2);
            let adds = api.adds.borrow();
            assert_eq!(adds.last().unwrap().1[0]["text"], adds[0].1[0]["text"]);
        }
    }

    #[test]
    fn without_a_key_lines_wait_and_nothing_is_sent() {
        let dir = tempfile::tempdir().unwrap();
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), None)],
            None,
            1,
            None,
            &|| true,
        )
        .unwrap();
        assert_eq!((t.lines, t.sent), (59, 0));
        assert_eq!(load(dir.path(), "p1").cooks["eng1"].pending.len(), 1);
    }

    #[test]
    fn the_daily_cap_stops_sending() {
        let dir = tempfile::tempdir().unwrap();
        let mut log = Log {
            day: 0,
            sent_today: DAY_TURNS,
            ..Log::default()
        };
        log.cooks.insert(
            "eng1".into(),
            CookLog {
                pending: vec![Chunk {
                    id: "seed".into(),
                    at: 0,
                    lines: many(50),
                }],
                ..CookLog::default()
            },
        );
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        write_json(&path(dir.path(), "p1"), &log).unwrap();
        let api = Fake {
            imports: RefCell::new(Vec::new()),
            done: false,
        };
        let t = tick(dir.path(), "p1", "Yoke", &[], Some(&api), 5, None, &|| true).unwrap();
        assert_eq!(t.sent, 0);
        assert!(api.imports.borrow().is_empty());
        // A new day sends again.
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[],
            Some(&api),
            DAY_MS + 5,
            None,
            &|| true,
        )
        .unwrap();
        assert_eq!(t.sent, 1);
    }

    #[test]
    fn a_short_batch_goes_once_it_has_waited() {
        let dir = tempfile::tempdir().unwrap();
        let api = Fake {
            imports: RefCell::new(Vec::new()),
            done: false,
        };
        let a = [agent(many(5), None)];
        let t = tick(dir.path(), "p1", "Yoke", &a, Some(&api), 1, None, &|| true).unwrap();
        assert_eq!(t.sent, 0);
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &a,
            Some(&api),
            1 + BATCH_MS,
            None,
            &|| true,
        )
        .unwrap();
        assert_eq!(t.sent, 1);
    }

    #[test]
    fn an_unreadable_file_is_set_aside_and_reading_starts_over() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        std::fs::write(path(dir.path(), "p1"), "{not json").unwrap();
        let t = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(5), None)],
            None,
            1,
            None,
            &|| true,
        )
        .unwrap();
        assert_eq!(t.errors.len(), 1, "{:?}", t.errors);
        let aside = path(dir.path(), "p1").with_extension("json.1.bad");
        assert_eq!(std::fs::read_to_string(aside).unwrap(), "{not json");
        assert_eq!(load(dir.path(), "p1").cooks["eng1"].pending.len(), 1);
    }

    #[test]
    fn a_file_that_cant_be_read_fails_the_round_and_stays() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be: reading it is an I/O error, not bad JSON.
        std::fs::create_dir_all(path(dir.path(), "p1")).unwrap();
        let r = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(5), None)],
            None,
            1,
            None,
            &|| true,
        );
        assert!(r.is_err());
        assert!(path(dir.path(), "p1").is_dir());
    }

    #[test]
    fn fresh_past_a_changed_line_needs_more_than_one_line_to_match() {
        // Cleared screen; an old "Done." recurs. Past the changed last line, "Done." alone
        // mustn't anchor, or "x" would be lost.
        let seen = lines(&["Done.", "Working 12s"]);
        assert_eq!(
            fresh(&seen, &lines(&["x", "Done.", "y"])),
            lines(&["x", "Done.", "y"])
        );
    }

    #[test]
    fn nothing_is_sent_once_turned_off_mid_round() {
        let dir = tempfile::tempdir().unwrap();
        let api = Fake {
            imports: RefCell::new(Vec::new()),
            done: false,
        };
        let r = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(60), None)],
            Some(&api),
            1,
            None,
            &|| false,
        );
        assert!(r.is_err());
        assert!(api.imports.borrow().is_empty());
    }

    #[test]
    fn turned_off_mid_tick_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let r = tick(
            dir.path(),
            "p1",
            "Yoke",
            &[agent(many(5), None)],
            None,
            1,
            None,
            &|| false,
        );
        assert!(r.is_err());
        assert!(!path(dir.path(), "p1").exists());
    }
}
