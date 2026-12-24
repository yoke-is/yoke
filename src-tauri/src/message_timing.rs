//! When each stage of a person's message happened, so the time people wait can be measured. One
//! line per stage in `message-timing/<UTC day>.jsonl` in the app's folder: ids, times, and the
//! agent, model and account that took the message; never its words. Nothing leaves this Mac, and
//! a week's files are kept.
//!
//! A message sent to several agents counts once for each. A stage nothing has recorded is
//! missing, never guessed.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const DAY_MS: u64 = 86_400_000;

/// How far apart the last look that found a message waiting and the first that found it taken may
/// be. Further apart (Yoke was closed, its Mac slept), the time it was taken isn't known. Another
/// Mac's swarm is read every 30 seconds.
const MAX_GAP_MS: u64 = 45_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    /// The host pressed Send, or an invited person's message went on to the agents: at once, or when
    /// the host approved it. The wait for that approval isn't the agents', so it isn't timed.
    Sent,
    /// It was in the thread as sent.
    Received,
    /// A front-line session was given it.
    Given,
    /// The first words of an agent or a front-line session, never Yoke's own: not its stand-in
    /// line, nor its receipt that a message was passed on.
    FirstWords,
    /// Yoke showed its own line because no words had come in time.
    StandIn,
    /// It was given to a second session too.
    Raced,
    Decided,
    HandoffSaved,
    /// An agent took it up.
    PickedUp,
    /// Its final reply was in the thread.
    Answered,
}

/// The stages timed from `Sent`, in the order they are shown.
const TIMED: [Stage; 7] = [
    Stage::Received,
    Stage::Given,
    Stage::FirstWords,
    Stage::Decided,
    Stage::HandoffSaved,
    Stage::PickedUp,
    Stage::Answered,
];

/// The agent that has a message. No model or account means its runtime's own.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Who {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Line {
    message: String,
    project: String,
    stage: Stage,
    at: u64,
    #[serde(flatten)]
    who: Who,
}

fn file(app_dir: &Path, day: u64) -> PathBuf {
    app_dir
        .join("message-timing")
        .join(format!("{}.jsonl", crate::yoked::log::day_name(day)))
}

/// Adds one stage of `message`, sent in `project`'s thread. A stage recorded twice keeps its
/// earliest time. One that can't be written is only noted: timing never holds up a message.
pub fn record(app_dir: &Path, project: &str, message: &str, stage: Stage, at: u64, who: Who) {
    let line = Line {
        message: message.into(),
        project: project.into(),
        stage,
        at,
        who,
    };
    let write = || -> io::Result<()> {
        let path = file(app_dir, at / DAY_MS);
        let dir = path.parent().unwrap_or(app_dir);
        fs::create_dir_all(dir)?;
        let new_day = !path.exists();
        let mut text = serde_json::to_string(&line).map_err(io::Error::other)?;
        text.push('\n');
        let mut f = OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(&path)?;
        // Start on a fresh line if a crash left a torn one.
        if f.metadata()?.len() > 0 {
            let mut last = [0u8];
            f.seek(SeekFrom::End(-1))?;
            f.read_exact(&mut last)?;
            if last[0] != b'\n' {
                text.insert(0, '\n');
            }
        }
        f.write_all(text.as_bytes())?;
        if new_day {
            crate::yoked::log::rotate(dir, at / DAY_MS)?;
        }
        Ok(())
    };
    if let Err(e) = write() {
        crate::applog::write(&format!("message timing not written: {e}"));
    }
}

/// When message `id` was sent, for a send that began at `began`. The window makes the host's ids
/// at the press, on this Mac's clock; an invited person's come from another clock.
pub fn pressed(id: &str, host: bool, began: u64) -> u64 {
    match ulid::Ulid::from_string(id) {
        Ok(id) if host => id.timestamp_ms().min(began),
        _ => began,
    }
}

/// A ticket as one read of its swarm shows it.
pub struct Seen<'a> {
    pub ticket: &'a str,
    pub full_id: Option<&'a str>,
    pub status: &'a str,
    /// Its agent is blocked or paused.
    pub held: bool,
    pub who: Who,
}

struct Pending {
    thread: String,
    /// The project whose swarm holds the ticket.
    to: String,
    ticket: String,
    /// When it was last known to be waiting.
    waiting: u64,
    /// Its pickup is recorded, or can't be known.
    settled: bool,
    who: Who,
}

#[derive(Default)]
struct State {
    /// By message id, from its send until its answer.
    pending: HashMap<String, Pending>,
    /// Tickets lately seen taken up, by project and id: a swarm names a change once, and that can
    /// be before the send that made the ticket has returned.
    taken: HashMap<(String, String), (u64, Who)>,
}

/// Follows each message from its send to its answer.
#[derive(Default)]
pub struct Tracker(Mutex<State>);

impl Tracker {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Message `id` went to `to`'s swarm as `ticket` at `at`. `joined`: the ticket is an earlier
    /// message's, and its agent reads this one only once it has answered that, so when it is taken
    /// up isn't known.
    #[allow(clippy::too_many_arguments)]
    pub fn sent(
        &self,
        app_dir: &Path,
        thread: &str,
        to: &str,
        id: &str,
        ticket: String,
        at: u64,
        joined: bool,
    ) {
        let mut state = self.state();
        state
            .pending
            .retain(|_, p| at.saturating_sub(p.waiting) < DAY_MS);
        let mut pending = Pending {
            thread: thread.into(),
            to: to.into(),
            ticket,
            waiting: at,
            settled: joined,
            who: Who::default(),
        };
        let key = (pending.to.clone(), pending.ticket.clone());
        if let Some((at, who)) = state.taken.remove(&key) {
            pending.who = who;
            pending.pick_up(app_dir, id, at);
        }
        state.pending.insert(id.into(), pending);
    }

    /// One read of `to`'s swarm, asked for at `asked` and answered at `now`: the tickets that
    /// changed since the read before it.
    pub fn look(&self, app_dir: &Path, to: &str, asked: u64, now: u64, changed: &[Seen]) {
        let mut state = self.state();
        state
            .taken
            .retain(|_, (at, _)| now.saturating_sub(*at) < MAX_GAP_MS);
        for seen in changed {
            // The lead's ticket completes when its turn starts, so a turn that then failed, as a
            // signed-out one does, shows only as the hold (`Record::pickup` in `chat/pickup.rs`).
            let failed = seen.held
                && seen.status == "completed"
                && seen.who.agent.as_deref() == Some("sous");
            let taken = !failed && matches!(seen.status, "delivered" | "completed");
            let over = failed || matches!(seen.status, "paused" | "failed" | "interrupted");
            let mut known = false;
            for (id, p) in state.pending.iter_mut() {
                if p.to != to || (p.ticket != seen.ticket && Some(&*p.ticket) != seen.full_id) {
                    continue;
                }
                known = true;
                p.who = seen.who.clone();
                if taken {
                    p.pick_up(app_dir, id, now);
                }
                p.settled |= over;
            }
            if taken && !known {
                for id in [Some(seen.ticket), seen.full_id].into_iter().flatten() {
                    let key = (to.to_string(), id.to_string());
                    state.taken.insert(key, (now, seen.who.clone()));
                }
            }
        }
        for p in state.pending.values_mut() {
            if p.to == to && !p.settled {
                p.waiting = p.waiting.max(asked);
            }
        }
    }

    /// An agent's reply to message `id` was recorded at `at`.
    pub fn replied(&self, app_dir: &Path, thread: &str, id: &str, at: u64, is_final: bool) {
        let mut state = self.state();
        let who = match state.pending.get_mut(id) {
            Some(p) => {
                p.pick_up(app_dir, id, at);
                p.who.clone()
            }
            None => Who::default(),
        };
        record(app_dir, thread, id, Stage::FirstWords, at, Who::default());
        if is_final {
            record(app_dir, thread, id, Stage::Answered, at, who);
            state.pending.remove(id);
        }
    }
}

impl Pending {
    fn pick_up(&mut self, app_dir: &Path, id: &str, at: u64) {
        if !self.settled && at.saturating_sub(self.waiting) <= MAX_GAP_MS {
            let who = self.who.clone();
            record(app_dir, &self.thread, id, Stage::PickedUp, at, who);
        }
        self.settled = true;
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Timed {
    pub stage: Stage,
    /// How many of the messages have a time for this stage.
    pub count: usize,
    pub median_ms: u64,
    pub p95_ms: u64,
}

/// How long the messages sent in the last 24 hours took to reach each stage.
#[derive(Debug, PartialEq, Serialize)]
pub struct Summary {
    pub messages: usize,
    /// Stages nothing has reached are left out.
    pub stages: Vec<Timed>,
    /// Messages that got Yoke's stand-in line. Counted apart: the line is no reply.
    pub stand_in: usize,
    pub raced: usize,
}

/// The smallest value that at least `percent` of the sorted `times` are at or under.
fn percentile(times: &[u64], percent: usize) -> u64 {
    let rank = (times.len() * percent).div_ceil(100).max(1);
    times.get(rank - 1).copied().unwrap_or_default()
}

pub fn summary(app_dir: &Path, project: &str, now: u64) -> io::Result<Summary> {
    let since = now.saturating_sub(DAY_MS);
    let mut messages: HashMap<String, HashMap<Stage, u64>> = HashMap::new();
    for day in since / DAY_MS..=now / DAY_MS {
        let text = match fs::read_to_string(file(app_dir, day)) {
            Ok(text) => text,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        // A line cut short by a crash, or written by a newer Yoke, is skipped.
        for line in text
            .lines()
            .filter_map(|l| serde_json::from_str::<Line>(l).ok())
        {
            if line.project == project {
                let at = messages
                    .entry(line.message)
                    .or_default()
                    .entry(line.stage)
                    .or_insert(line.at);
                *at = line.at.min(*at);
            }
        }
    }
    messages.retain(|_, stages| stages.get(&Stage::Sent).is_some_and(|at| *at >= since));
    let count = |stage| {
        let reached = messages.values().filter(|s| s.contains_key(&stage));
        reached.count()
    };
    let stages = TIMED.into_iter().filter_map(|stage| {
        let mut times: Vec<u64> = messages
            .values()
            .filter_map(|s| Some(s.get(&stage)?.saturating_sub(*s.get(&Stage::Sent)?)))
            .collect();
        times.sort_unstable();
        (!times.is_empty()).then(|| Timed {
            stage,
            count: times.len(),
            median_ms: percentile(&times, 50),
            p95_ms: percentile(&times, 95),
        })
    });
    Ok(Summary {
        messages: messages.len(),
        stages: stages.collect(),
        stand_in: count(Stage::StandIn),
        raced: count(Stage::Raced),
    })
}

#[cfg(test)]
mod tests;
