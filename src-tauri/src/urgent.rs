//! Keeps Urgent rare: when more than `MANY` of a project's open tasks are Urgent, the Inbox lists
//! those nothing has happened on lately, and lowers them to High only when the host presses the
//! button. The host can keep any of them, or all, and undo either.
//!
//! The window offers the tasks the Board's own rules hold for no other reason (`mayBeListed`
//! in `src/urgentLogic.ts`); this decides which of them have been quiet, and keeps the list, what was
//! kept and the last day's answers in `urgent/<project>.json` on this Mac. Only a project whose tasks are
//! in Beads on this Mac's own tracker gets a list: others don't say enough to call a task quiet.

use crate::beads::{Bead, LastTimes};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{read_json, write_json, Project};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

/// A list is offered when more tasks than this are Urgent.
const MANY: usize = 10;
const HOUR: u64 = 60 * 60 * 1000;
const DAY: u64 = 24 * HOUR;
/// How long nothing has happened on a task nobody has, and on one somebody has.
const UNCLAIMED_QUIET: u64 = DAY;
const ASSIGNED_QUIET: u64 = 3 * DAY;
/// How long a kept task isn't listed again, and how long an answer holds back a short new list.
const KEEP: u64 = 7 * DAY;
/// This many quiet tasks are listed again a day after an answer; fewer wait for `KEEP`.
const WORTH_ASKING: usize = 5;

/// A task as it was when it was listed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Row {
    pub id: String,
    /// Who had it; nobody when none.
    pub assignee: Option<String>,
    /// When it was last edited or commented on.
    pub quiet_since: u64,
    /// Its labels and what blocks it, which bd changes without a new update time.
    #[serde(default)]
    pub labels: BTreeSet<String>,
    #[serde(default)]
    pub blocked_by: BTreeSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Lowered,
    /// Saved before the change is asked for, until the task is read again to see if it was made.
    Unsure,
    /// It wasn't lowered: it changed after it was listed.
    Left,
    /// It has been deleted.
    Gone,
    /// Saved before an Undo asks for it to be Urgent again, until it is read again.
    Restoring,
    /// An Undo made it Urgent again.
    Restored,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Lowered,
    Kept,
}

/// One of the host's answers, as far as it has got.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Answer {
    pub id: u64,
    pub kind: Kind,
    pub at: u64,
    /// The rows it was about, for Undo to list again when they were kept.
    pub rows: Vec<Row>,
    /// What became of each task pressed on; empty when they were kept.
    pub tasks: BTreeMap<String, Outcome>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    listed_at: Option<u64>,
    rows: Vec<Row>,
    /// Task id → since when every look has found the Board holding it for no reason. What held a
    /// task (a label, a blocker, a date, a child) often ends without a change to the task itself,
    /// and one just freed isn't forgotten, however old its last edit.
    free: BTreeMap<String, u64>,
    /// When the last look was. After a day without one, nothing vouches for `free`.
    looked_at: Option<u64>,
    /// Task id → when it was kept.
    kept: BTreeMap<String, u64>,
    /// When the last list was answered to its end.
    answered_at: Option<u64>,
    /// The answers that can still be undone, oldest first.
    answers: Vec<Answer>,
}

impl Saved {
    fn long_free(&self, id: &str, now: u64) -> bool {
        self.free.get(id).is_some_and(|at| past(*at, DAY, now))
    }

    fn answered(&mut self, kind: Kind, now: u64, rows: Vec<Row>, tasks: BTreeMap<String, Outcome>) {
        self.answers.retain(|a| !past(a.at, DAY, now));
        let id = self.answers.iter().map(|a| a.id + 1).max().unwrap_or(1);
        self.answers.push(Answer {
            id,
            kind,
            at: now,
            rows,
            tasks,
        });
    }
}

/// What the window draws.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct View {
    /// How many open tasks are Urgent now.
    pub urgent: usize,
    /// The listed tasks still as they were listed; none once `MANY` or fewer are Urgent.
    pub rows: Vec<Row>,
    /// The last day's answers that weren't undone, oldest first.
    pub answers: Vec<Answer>,
}

/// The project's tracker, and the time.
pub struct Tracker<'a> {
    pub list: &'a dyn Fn() -> Result<Vec<Bead>>,
    /// Each named task's newest comment time, or none when it couldn't be read.
    pub comments: &'a dyn Fn(&[Bead], &[String]) -> LastTimes,
    pub set: &'a dyn Fn(&[String], u8) -> Result<()>,
    pub now: &'a dyn Fn() -> u64,
    /// Enters in the project's audit log that a task was lowered or made Urgent again.
    pub log: &'a dyn Fn(&str, Outcome),
}

/// Each project's lock, by its file, held across each step so two windows' presses don't overlap.
static WORKING: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Default::default);

/// Run `f` with `project`'s lock held. One project's slow tracker holds up no other's.
fn alone<T>(dir: &Path, project: &str, f: impl FnOnce() -> T) -> T {
    let lock = {
        let mut all = WORKING.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(all.entry(file(dir, project)).or_default())
    };
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

fn file(dir: &Path, project: &str) -> PathBuf {
    dir.join("urgent").join(format!("{project}.json"))
}

fn load(dir: &Path, project: &str) -> Result<Saved> {
    Ok(read_json(&file(dir, project))?.unwrap_or_default())
}

fn save(dir: &Path, project: &str, saved: &Saved) -> Result<()> {
    Ok(write_json(&file(dir, project), saved)?)
}

/// Whether `ms` or more passed from `at` to `now`. A time still to come (the clock was set back)
/// counts as long past, so nothing waits on a clock that was wrong.
fn past(at: u64, ms: u64, now: u64) -> bool {
    now.checked_sub(at).is_none_or(|gone| gone >= ms)
}

fn assignee(b: &Bead) -> Option<String> {
    let name = b.assignee.as_deref().unwrap_or_default().trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn is_urgent(b: &Bead, now: u64) -> bool {
    let deferred = b
        .defer_until
        .as_deref()
        .and_then(crate::front_facts::epoch_ms);
    b.priority == Some(0)
        && b.status != "closed"
        && b.issue_type != "epic"
        && deferred.is_none_or(|until| until <= now)
}

fn blockers(b: &Bead) -> impl Iterator<Item = &String> {
    let blocks = b.dependencies.iter().filter(|d| d.dep_type == "blocks");
    blocks.map(|d| &d.depends_on_id)
}

/// When `b` was last edited or commented on; none when that can't be told.
fn touched(b: &Bead, comments: &LastTimes) -> Option<u64> {
    let read = |at: &str| crate::front_facts::epoch_ms(at);
    let changed = read(b.updated_at.as_deref()?)?;
    if b.comment_count? == 0 {
        return Some(changed);
    }
    Some(changed.max(read(comments.get(&b.id)?.as_deref()?)?))
}

/// The tasks named in `ids` as they are now: those Urgent, whose last touch can be told.
fn rows_now(t: &Tracker, all: &[Bead], ids: &[String]) -> Vec<Row> {
    let now = (t.now)();
    let named: Vec<&Bead> = all
        .iter()
        .filter(|b| ids.contains(&b.id) && is_urgent(b, now))
        .collect();
    let comments = if named.is_empty() {
        LastTimes::default()
    } else {
        let ids: Vec<String> = named.iter().map(|b| b.id.clone()).collect();
        (t.comments)(all, &ids)
    };
    named
        .into_iter()
        .filter_map(|b| {
            Some(Row {
                id: b.id.clone(),
                assignee: assignee(b),
                quiet_since: touched(b, &comments)?,
                labels: b.labels.iter().cloned().collect(),
                blocked_by: blockers(b).cloned().collect(),
            })
        })
        .collect()
}

fn ids(rows: &[Row]) -> Vec<String> {
    rows.iter().map(|r| r.id.clone()).collect()
}

/// The listed tasks still as they were listed, and free for a day still: a row leaves once anything
/// changes on its task or holds it.
fn standing(t: &Tracker, all: &[Bead], saved: &Saved) -> Vec<Row> {
    let current = rows_now(t, all, &ids(&saved.rows));
    let now = (t.now)();
    let listed = saved.rows.iter();
    let listed = listed.filter(|r| current.contains(r) && saved.long_free(&r.id, now));
    listed.cloned().collect()
}

fn view(t: &Tracker, all: &[Bead], saved: &Saved) -> View {
    let now = (t.now)();
    let urgent = all.iter().filter(|b| is_urgent(b, now)).count();
    let rows = if urgent > MANY {
        standing(t, all, saved)
    } else {
        Vec::new()
    };
    View {
        urgent,
        rows,
        answers: (saved.answers.iter())
            .filter(|a| !past(a.at, DAY, now))
            .cloned()
            .collect(),
    }
}

/// The project's list. A new one is made when the last is a day old, from `ids`, tasks the Board
/// holds for no other reason: those that have been so for a day, have been quiet long enough and
/// weren't kept lately.
pub fn look(dir: &Path, project: &str, ids: &[String], t: &Tracker) -> Result<View> {
    alone(dir, project, || {
        let (mut saved, all) = open(dir, project, t)?;
        let now = (t.now)();
        let watched = saved.looked_at.is_some_and(|at| !past(at, DAY, now));
        saved.free.retain(|id, _| watched && ids.contains(id));
        for id in ids {
            saved.free.entry(id.clone()).or_insert(now);
        }
        saved.looked_at = Some(now);
        save(dir, project, &saved)?;
        let urgent = all.iter().filter(|b| is_urgent(b, now)).count();
        if urgent > MANY && saved.listed_at.is_none_or(|at| past(at, DAY, now)) {
            saved.kept.retain(|_, at| !past(*at, KEEP, now));
            let mut quiet = rows_now(t, &all, ids);
            quiet.retain(|r| {
                let long = if r.assignee.is_some() {
                    ASSIGNED_QUIET
                } else {
                    UNCLAIMED_QUIET
                };
                !saved.kept.contains_key(&r.id)
                    && saved.long_free(&r.id, now)
                    && now
                        .checked_sub(r.quiet_since)
                        .is_some_and(|gone| gone >= long)
            });
            quiet.sort_by_key(|r| r.quiet_since);
            let answered_lately = saved.answered_at.is_some_and(|at| !past(at, KEEP, now));
            if !quiet.is_empty() && (quiet.len() >= WORTH_ASKING || !answered_lately) {
                saved.listed_at = Some(now);
                saved.answered_at = None;
                saved.rows = quiet;
                save(dir, project, &saved)?;
            }
        }
        Ok(view(t, &all, &saved))
    })
}

/// Keep `ids` Urgent as the host: they leave the list, and aren't listed again for `KEEP`.
pub fn keep(dir: &Path, project: &str, ids: &[String], t: &Tracker) -> Result<View> {
    alone(dir, project, || {
        let (mut saved, all) = open(dir, project, t)?;
        let now = (t.now)();
        let (kept, rest): (Vec<Row>, Vec<Row>) =
            saved.rows.drain(..).partition(|r| ids.contains(&r.id));
        saved.rows = rest;
        if !kept.is_empty() {
            for r in &kept {
                saved.kept.insert(r.id.clone(), now);
            }
            saved.answered(Kind::Kept, now, kept, BTreeMap::new());
        }
        let v = view(t, &all, &saved);
        if standing(t, &all, &saved).is_empty() {
            saved.answered_at = Some(now);
        }
        save(dir, project, &saved)?;
        Ok(v)
    })
}

/// Find out from the tasks as just read what each change still in doubt did: log those made, and
/// list again a task that is Urgent still. Says whether anything was in doubt.
fn settle(saved: &mut Saved, all: &[Bead], t: &Tracker) -> bool {
    let mut settled = false;
    let mut lowered_at = None;
    let mut back = Vec::new();
    for answer in &mut saved.answers {
        let (rows, at) = (&answer.rows, answer.at);
        answer.tasks.retain(|id, outcome| {
            let restoring = *outcome == Outcome::Restoring;
            if !restoring && *outcome != Outcome::Unsure {
                return true;
            }
            let task = all.iter().find(|b| b.id == *id);
            let priority = task.and_then(|b| b.priority);
            settled = true;
            *outcome = match (priority, restoring) {
                (Some(0), false) => {
                    back.extend(rows.iter().find(|r| r.id == *id).cloned());
                    return false;
                }
                (Some(0), true) => {
                    saved.kept.insert(id.clone(), (t.now)());
                    Outcome::Restored
                }
                (Some(1), _) => {
                    lowered_at = Some(at);
                    Outcome::Lowered
                }
                _ if task.is_none() => Outcome::Gone,
                _ => Outcome::Left,
            };
            if matches!(outcome, Outcome::Restored | Outcome::Gone)
                || (*outcome == Outcome::Lowered && !restoring)
            {
                (t.log)(id, *outcome);
            }
            true
        });
    }
    // An answer goes once nothing of it is left to say or undo.
    saved
        .answers
        .retain(|a| a.kind == Kind::Kept || a.tasks.values().any(|o| *o != Outcome::Restored));
    if !back.is_empty() {
        saved.rows.append(&mut back);
        saved.answered_at = None;
    } else if saved.rows.is_empty() {
        saved.answered_at = saved.answered_at.or(lowered_at);
    }
    settled
}

/// The project's saved list and its tasks, with every change that was in doubt settled.
fn open(dir: &Path, project: &str, t: &Tracker) -> Result<(Saved, Vec<Bead>)> {
    let mut saved = load(dir, project)?;
    let all = (t.list)()?;
    if settle(&mut saved, &all, t) {
        save(dir, project, &saved)?;
    }
    Ok((saved, all))
}

fn with(tasks: &BTreeMap<String, Outcome>, outcome: Outcome) -> Vec<String> {
    let named = tasks.iter().filter(|(_, o)| **o == outcome);
    named.map(|(id, _)| id.clone()).collect()
}

/// Ask for `ids` to be `priority`, then read them again to settle what became of them. `saved`
/// already says they are in doubt, so a crash or a tracker that doesn't answer leaves that saved,
/// and the next read settles it. Returns the tasks as read after it, which say whether the change
/// was made whatever the tracker answered; none when they couldn't be read.
fn change(
    dir: &Path,
    project: &str,
    saved: &mut Saved,
    ids: &[String],
    priority: u8,
    t: &Tracker,
) -> Result<Option<Vec<Bead>>> {
    save(dir, project, saved)?;
    let done = (t.set)(ids, priority);
    if let Err(e) = &done {
        crate::applog::write(&format!("changing Urgent tasks in {project}: {e}"));
    }
    let Ok(all) = (t.list)() else {
        return Ok(None);
    };
    settle(saved, &all, t);
    save(dir, project, saved)?;
    let made = |id: &String| {
        let mut named = all.iter().filter(|b| b.id == *id);
        named.any(|b| b.priority == Some(priority.into()))
    };
    if !ids.iter().all(made) {
        done?;
    }
    Ok(Some(all))
}

/// Lower the listed tasks named in `shown` to High, as the host. One that changed since it was
/// listed is left.
pub fn lower(dir: &Path, project: &str, shown: &[String], t: &Tracker) -> Result<View> {
    alone(dir, project, || {
        let (mut saved, all) = open(dir, project, t)?;
        let (pressed, rest): (Vec<Row>, Vec<Row>) =
            saved.rows.drain(..).partition(|r| shown.contains(&r.id));
        if pressed.is_empty() {
            return Err(BridgeError::Refused(
                "This list has changed. Look at it again, then choose.".into(),
            ));
        }
        saved.rows = rest;
        let current = rows_now(t, &all, &ids(&pressed));
        let mut tasks = BTreeMap::new();
        for r in &pressed {
            let outcome = if current.contains(r) {
                Outcome::Unsure
            } else if all.iter().any(|b| b.id == r.id) {
                Outcome::Left
            } else {
                Outcome::Gone
            };
            tasks.insert(r.id.clone(), outcome);
        }
        let to = with(&tasks, Outcome::Unsure);
        let now = (t.now)();
        saved.answered(Kind::Lowered, now, pressed, tasks);
        let after = if to.is_empty() {
            None
        } else {
            change(dir, project, &mut saved, &to, 1, t)?
        };
        let all = after.unwrap_or(all);
        let v = view(t, &all, &saved);
        if standing(t, &all, &saved).is_empty() {
            saved.answered_at = Some(now);
        }
        save(dir, project, &saved)?;
        Ok(v)
    })
}

/// Take back answer `id`. Tasks it lowered that are still High are Urgent again, and aren't listed
/// for `KEEP`; kept ones are listed again. An answer stays while a task of it couldn't be made
/// Urgent again.
pub fn undo(dir: &Path, project: &str, id: u64, t: &Tracker) -> Result<View> {
    alone(dir, project, || {
        let now = (t.now)();
        let there = |saved: &Saved| {
            let mut answers = saved.answers.iter();
            answers.position(|a| a.id == id && !past(a.at, DAY, now))
        };
        if there(&load(dir, project)?).is_none() {
            return Err(BridgeError::Refused(
                "There's nothing to undo here any more.".into(),
            ));
        }
        let (mut saved, mut all) = open(dir, project, t)?;
        // Settling can show that nothing was lowered after all.
        let Some(i) = there(&saved) else {
            return Ok(view(t, &all, &saved));
        };
        if saved.answers[i].kind == Kind::Kept {
            let mut answer = saved.answers.remove(i);
            for r in &answer.rows {
                saved.kept.remove(&r.id);
            }
            saved.rows.append(&mut answer.rows);
            saved.answered_at = None;
        } else {
            let tasks = &mut saved.answers[i].tasks;
            for (id, outcome) in tasks.iter_mut().filter(|(_, o)| **o == Outcome::Lowered) {
                *outcome = match all.iter().find(|b| b.id == *id) {
                    Some(b) if b.priority == Some(1) => Outcome::Restoring,
                    // One changed again since is left as it is.
                    Some(_) => Outcome::Left,
                    None => Outcome::Gone,
                };
            }
            let to = with(tasks, Outcome::Restoring);
            if !to.is_empty() {
                all = change(dir, project, &mut saved, &to, 0, t)?.unwrap_or(all);
            }
        }
        save(dir, project, &saved)?;
        Ok(view(t, &all, &saved))
    })
}

/// Forget a removed project's list and what was kept.
pub fn forget_project(dir: &Path, project: &str) -> std::io::Result<()> {
    alone(dir, project, || {
        match std::fs::remove_file(file(dir, project)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    })
}

/// Whether `project`'s tasks are in Beads, on this Mac's own tracker.
fn offered(b: &KitchenBridge, project: &Project) -> Result<bool> {
    Ok(project.is_local()
        && b.store().storage(&project.id)?.tasks == crate::storage::Tasks::Beads
        && !crate::bd_mirror::kept_here(project))
}

/// Run `f` on `project`'s real tracker; none for a project that gets no list. `fresh` reads the
/// tasks anew, as a press must; a look takes the list the Board last read.
pub fn at<T>(
    b: &KitchenBridge,
    project: &Project,
    fresh: bool,
    f: impl FnOnce(&Path, &Tracker) -> Result<T>,
) -> Result<Option<T>> {
    if !offered(b, project)? {
        return Ok(None);
    }
    let tracker = Tracker {
        list: &|| {
            if fresh {
                crate::beads::list(b, project)
            } else {
                crate::beads::recent(b, project, crate::beads::READ_TIMEOUT)
            }
        },
        comments: &|all, ids| crate::beads::last_comments_in(b, project, all, ids),
        set: &|ids, priority| crate::beads::set_priorities(b, project, ids, priority),
        now: &crate::chat::now_ms,
        log: &|task, outcome| {
            let what = match outcome {
                Outcome::Lowered => "lowered a task from Urgent to High",
                Outcome::Restored => "made a task Urgent again, undoing its change to High",
                _ => "asked to change a task's priority; it was deleted before Yoke could check whether it changed",
            };
            let (dir, at) = (b.store().dir(), crate::chat::now_ms());
            crate::audit::host_did_to_task(dir, &project.id, task, what, at);
        },
    };
    f(b.store().dir(), &tracker).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    const NOW: u64 = 1_800_000_000_000;

    /// `ms` as bd writes a time.
    fn stamp(ms: u64) -> String {
        let at = crate::said::stamp(ms);
        let (day, clock) = at.trim_end_matches(" UTC").split_once(' ').unwrap();
        format!("{day}T{clock}:{:02}Z", ms / 1000 % 60)
    }

    struct Fake {
        dir: tempfile::TempDir,
        beads: RefCell<Vec<Bead>>,
        comments: RefCell<LastTimes>,
        writes: RefCell<Vec<(Vec<String>, u8)>>,
        log: RefCell<Vec<(String, Outcome)>>,
        now: Cell<u64>,
        /// How many of the tasks in a write it makes before it fails; every one when none.
        stops_after: Cell<Option<usize>>,
        /// Whether the tasks can't be read once a write is asked for.
        blind: Cell<bool>,
        /// Whether a write that is made is answered with an error.
        lies: Cell<bool>,
        /// The writes made before `blind` was set.
        seen: Cell<usize>,
    }

    impl Fake {
        /// `n` Urgent tasks, t-1 up, nobody's and untouched for 2 days.
        fn new(n: usize) -> Fake {
            let beads = (1..=n).map(|i| {
                serde_json::from_value(serde_json::json!({
                    "id": format!("t-{i}"), "status": "open", "issue_type": "task", "priority": 0,
                    "comment_count": 0, "updated_at": stamp(NOW - 2 * DAY),
                }))
                .unwrap()
            });
            Fake {
                dir: tempfile::tempdir().unwrap(),
                beads: RefCell::new(beads.collect()),
                comments: Default::default(),
                writes: Default::default(),
                log: Default::default(),
                now: Cell::new(NOW),
                stops_after: Cell::new(None),
                blind: Cell::new(false),
                lies: Cell::new(false),
                seen: Cell::new(0),
            }
        }
        fn with<T>(&self, f: impl FnOnce(&Path, &Tracker) -> T) -> T {
            let set = |ids: &[String], p: u8| {
                self.writes.borrow_mut().push((ids.to_vec(), p));
                let made = self.stops_after.get().unwrap_or(ids.len());
                for id in ids.iter().take(made) {
                    self.edit(id, |b| {
                        b.priority = Some(p.into());
                        b.updated_at = Some(stamp(self.now.get()));
                    });
                }
                if made < ids.len() || self.lies.get() {
                    return Err(BridgeError::Timeout("bd".into()));
                }
                Ok(())
            };
            f(
                self.dir.path(),
                &Tracker {
                    list: &|| {
                        if self.blind.get() && self.writes.borrow().len() > self.seen.get() {
                            return Err(BridgeError::Timeout("bd".into()));
                        }
                        Ok(self.beads.borrow().clone())
                    },
                    comments: &|_, _| self.comments.borrow().clone(),
                    set: &set,
                    now: &|| self.now.get(),
                    log: &|id, o| self.log.borrow_mut().push((id.to_string(), o)),
                },
            )
        }
        fn edit(&self, id: &str, f: impl FnOnce(&mut Bead)) {
            f(self
                .beads
                .borrow_mut()
                .iter_mut()
                .find(|b| b.id == id)
                .unwrap());
        }
        fn go_blind(&self) {
            self.seen.set(self.writes.borrow().len());
            self.blind.set(true);
        }
        fn logged(&self, outcome: Outcome) -> Vec<String> {
            let log = self.log.borrow();
            let named = log.iter().filter(|(_, o)| *o == outcome);
            named.map(|(id, _)| id.clone()).collect()
        }
        fn later(&self, ms: u64) {
            self.now.set(self.now.get() + ms);
        }
        /// A look at `ids` as tasks nothing has held for days.
        fn offer(&self, ids: &[&str]) -> Vec<String> {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            super::ids(
                &self
                    .with(|d, t| {
                        let mut saved = load(d, "p").unwrap();
                        saved.free = ids.iter().map(|id| (id.clone(), 0)).collect();
                        saved.looked_at = Some((t.now)());
                        save(d, "p", &saved).unwrap();
                        look(d, "p", &ids, t)
                    })
                    .unwrap()
                    .rows,
            )
        }
        /// A look at `ids` as the window asks for one.
        fn look(&self, ids: &[&str]) -> Vec<String> {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            super::ids(&self.with(|d, t| look(d, "p", &ids, t)).unwrap().rows)
        }
        fn read(&self) -> View {
            self.with(|d, t| open(d, "p", t).map(|(saved, all)| view(t, &all, &saved)))
                .unwrap()
        }
        fn lower(&self, ids: &[&str]) -> Result<View> {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            self.with(|d, t| lower(d, "p", &ids, t))
        }
        fn keep(&self, ids: &[&str]) -> View {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            self.with(|d, t| keep(d, "p", &ids, t)).unwrap()
        }
        /// Undo the newest answer.
        fn undo(&self) -> Result<View> {
            let id = self
                .with(|d, _| load(d, "p"))
                .unwrap()
                .answers
                .last()
                .map_or(0, |a| a.id);
            self.with(|d, t| undo(d, "p", id, t))
        }
        fn priority(&self, id: &str) -> Option<i64> {
            self.beads
                .borrow()
                .iter()
                .find(|b| b.id == id)
                .unwrap()
                .priority
        }
    }

    #[test]
    fn eleven_urgent_tasks_get_a_list_and_ten_dont() {
        assert_eq!(Fake::new(10).offer(&["t-1", "t-2"]), [""; 0]);
        assert_eq!(Fake::new(11).offer(&["t-1", "t-2"]), ["t-1", "t-2"]);
        // An epic, a closed task and one put off until later aren't counted.
        for change in [
            (|b: &mut Bead| b.issue_type = "epic".into()) as fn(&mut Bead),
            |b| b.status = "closed".into(),
            |b| b.defer_until = Some(stamp(NOW + DAY)),
            |b| b.priority = Some(1),
        ] {
            let f = Fake::new(11);
            f.edit("t-11", change);
            assert_eq!(f.offer(&["t-1"]), [""; 0]);
        }
        // Down to ten, the list goes.
        let f = Fake::new(11);
        f.offer(&["t-1"]);
        f.edit("t-11", |b| b.status = "closed".into());
        assert!(f.read().rows.is_empty());
    }

    #[test]
    fn only_quiet_tasks_are_listed_and_a_comment_counts_as_news() {
        let f = Fake::new(20);
        let ago = |ms: u64| Some(stamp(NOW - ms));
        f.edit("t-1", |b| b.updated_at = ago(DAY - HOUR));
        f.edit("t-2", |b| b.updated_at = ago(DAY));
        f.edit("t-3", |b| b.assignee = Some("wren".into()));
        f.edit("t-4", |b| {
            b.assignee = Some("wren".into());
            b.updated_at = ago(3 * DAY);
        });
        f.edit("t-5", |b| b.comment_count = Some(1));
        f.edit("t-6", |b| b.comment_count = Some(1));
        f.edit("t-7", |b| b.comment_count = Some(1));
        f.edit("t-8", |b| b.comment_count = None);
        *f.comments.borrow_mut() = [
            ("t-5".to_string(), ago(HOUR)),
            ("t-6".to_string(), ago(DAY + HOUR)),
            ("t-7".to_string(), None),
        ]
        .into();
        // Quietest first; t-7's comments and t-8's count can't be read, so neither is called quiet.
        let ids = ["t-1", "t-2", "t-3", "t-4", "t-5", "t-6", "t-7", "t-8"];
        assert_eq!(f.offer(&ids), ["t-4", "t-6", "t-2"]);
        let rows = f.read().rows;
        assert_eq!(rows[0].assignee.as_deref(), Some("wren"));
        assert_eq!(rows[1].quiet_since, NOW - DAY - HOUR);
        // Once something happens on one, it leaves the list.
        f.edit("t-2", |b| b.comment_count = Some(1));
        f.comments.borrow_mut().insert("t-2".into(), ago(0));
        f.edit("t-4", |b| b.assignee = Some("finch".into()));
        assert_eq!(super::ids(&f.read().rows), ["t-6"]);
        // A label or a blocker counts too, though bd keeps the update time it had.
        for change in [
            (|b: &mut Bead| b.labels = vec!["needs-you".into()]) as fn(&mut Bead),
            |b| {
                let on = r#"[{"depends_on_id":"t-9","type":"blocks"}]"#;
                b.dependencies = serde_json::from_str(on).unwrap();
            },
        ] {
            let f = Fake::new(12);
            f.offer(&["t-1", "t-2"]);
            f.edit("t-1", change);
            assert_eq!(super::ids(&f.read().rows), ["t-2"]);
            f.lower(&["t-1", "t-2"]).unwrap();
            assert_eq!(f.priority("t-1"), Some(0));
        }
    }

    #[test]
    fn the_press_lowers_only_what_was_shown_and_undo_restores_it() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3", "t-4"]);
        f.edit("t-2", |b| b.assignee = Some("wren".into()));
        // t-9 was never listed, and t-4 wasn't on the card pressed.
        let v = f.lower(&["t-1", "t-2", "t-3", "t-9"]).unwrap();
        assert_eq!(f.logged(Outcome::Lowered), ["t-1", "t-3"]);
        assert_eq!(
            *f.writes.borrow(),
            [(vec!["t-1".to_string(), "t-3".into()], 1)]
        );
        assert_eq!(v.answers[0].tasks["t-2"], Outcome::Left);
        assert_eq!(f.priority("t-9"), Some(0));
        // One changed since is left as it is.
        f.edit("t-3", |b| b.priority = Some(2));
        let v = f.undo().unwrap();
        assert_eq!(v.answers[0].tasks["t-3"], Outcome::Left);
        assert_eq!(f.logged(Outcome::Restored), ["t-1"]);
        assert_eq!((f.priority("t-1"), f.priority("t-3")), (Some(0), Some(2)));
        f.undo().unwrap();
        assert_eq!(f.writes.borrow().len(), 2, "there is no more to undo");
    }

    #[test]
    fn a_change_that_fails_leaves_its_tasks_listed() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        f.stops_after.set(Some(0));
        assert!(f.lower(&["t-1", "t-2"]).is_err());
        let v = f.read();
        assert_eq!(super::ids(&v.rows), ["t-1", "t-2"]);
        assert!(v.answers.is_empty() && f.log.borrow().is_empty());

        // As far as it got, it can be undone; the rest can be pressed again.
        let f = Fake::new(13);
        f.offer(&["t-1", "t-2"]);
        f.stops_after.set(Some(1));
        assert!(f.lower(&["t-1", "t-2"]).is_err());
        let v = f.read();
        assert_eq!(super::ids(&v.rows), ["t-2"]);
        assert_eq!(
            v.answers[0].tasks,
            [("t-1".to_string(), Outcome::Lowered)].into()
        );
        f.stops_after.set(None);
        assert_eq!(f.lower(&["t-2"]).unwrap().answers.len(), 2);
    }

    #[test]
    fn a_change_that_was_made_isnt_called_failed_whatever_the_tracker_answered() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        f.lies.set(true);
        let v = f.lower(&["t-1", "t-2"]).unwrap();
        assert_eq!(
            super::with(&v.answers[0].tasks, Outcome::Lowered),
            ["t-1", "t-2"]
        );
        assert!(f.undo().unwrap().answers.is_empty());
        assert_eq!(f.priority("t-1"), Some(0));
    }

    #[test]
    fn a_change_that_couldnt_be_read_back_is_settled_and_logged_by_the_next_look() {
        let f = Fake::new(13);
        f.offer(&["t-1"]);
        f.go_blind();
        // It may well have been made, so it isn't called failed.
        f.lower(&["t-1"]).unwrap();
        let saved = f.with(|d, _| load(d, "p")).unwrap();
        assert_eq!(saved.answers[0].tasks["t-1"], Outcome::Unsure);
        assert!(f.log.borrow().is_empty());
        f.blind.set(false);
        assert_eq!(f.read().answers[0].tasks["t-1"], Outcome::Lowered);
        f.read();
        assert_eq!(f.logged(Outcome::Lowered), ["t-1"], "once");
        // The list was answered, so a short new one waits its week.
        f.later(DAY - HOUR);
        assert_eq!(f.offer(&["t-2"]), [""; 0]);
        f.later(HOUR);
        assert_eq!(f.offer(&["t-2"]), [""; 0]);
        f.now.set(NOW);

        // Its Undo the same way.
        f.go_blind();
        let v = f.undo().unwrap();
        assert_eq!(v.answers[0].tasks["t-1"], Outcome::Restoring);
        f.blind.set(false);
        assert!(f.read().answers.is_empty());
        assert_eq!(f.logged(Outcome::Restored), ["t-1"]);
        assert_eq!(f.priority("t-1"), Some(0));
        f.later(2 * DAY);
        assert_eq!(
            f.offer(&["t-1"]),
            [""; 0],
            "it isn't listed again for a week"
        );
    }

    #[test]
    fn a_task_is_listed_only_once_nothing_has_held_it_for_a_day() {
        let f = Fake::new(12);
        assert_eq!(
            f.look(&["t-1", "t-2"]),
            [""; 0],
            "edited long ago, but first seen now"
        );
        // Something holds t-2 for a while, which its own last edit doesn't show.
        f.later(12 * HOUR);
        f.look(&["t-1"]);
        f.later(HOUR);
        f.look(&["t-1", "t-2"]);
        f.later(11 * HOUR);
        assert_eq!(f.look(&["t-1", "t-2"]), ["t-1"]);
        f.later(12 * HOUR);
        f.look(&["t-1", "t-2"]);
        f.later(12 * HOUR);
        assert_eq!(f.look(&["t-1", "t-2"]), ["t-1", "t-2"]);
    }

    #[test]
    fn a_day_without_a_look_starts_the_wait_again() {
        let f = Fake::new(12);
        f.look(&["t-1"]);
        f.later(4 * DAY);
        assert_eq!(f.look(&["t-1"]), [""; 0], "it may have been held meanwhile");
        f.later(DAY - HOUR);
        assert_eq!(f.look(&["t-1"]), [""; 0]);
        f.later(HOUR);
        assert_eq!(f.look(&["t-1"]), ["t-1"]);
    }

    #[test]
    fn a_listed_task_that_was_held_waits_a_day_to_come_back() {
        let f = Fake::new(12);
        assert_eq!(f.offer(&["t-1", "t-2"]), ["t-1", "t-2"]);
        f.later(HOUR);
        assert_eq!(f.look(&["t-2"]), ["t-2"]);
        f.later(HOUR);
        assert_eq!(f.look(&["t-1", "t-2"]), ["t-2"]);
        f.later(DAY - HOUR);
        assert_eq!(f.look(&["t-1", "t-2"]), ["t-2"]);
        // That look made the day's list, so it is on the next.
        f.later(12 * HOUR);
        f.look(&["t-1", "t-2"]);
        f.later(12 * HOUR);
        assert_eq!(f.look(&["t-1", "t-2"]), ["t-1", "t-2"]);
    }

    #[test]
    fn a_task_deleted_before_a_press_isnt_called_changed() {
        let f = Fake::new(14);
        let delete = |id: &str| f.beads.borrow_mut().retain(|b| b.id != id);
        f.offer(&["t-1", "t-2"]);
        delete("t-1");
        let v = f.lower(&["t-1", "t-2"]).unwrap();
        assert_eq!(v.answers[0].tasks["t-1"], Outcome::Gone);
        assert_eq!(v.answers[0].tasks["t-2"], Outcome::Lowered);
        delete("t-2");
        assert_eq!(f.undo().unwrap().answers[0].tasks["t-2"], Outcome::Gone);
    }

    #[test]
    fn a_task_deleted_while_in_doubt_is_no_longer_in_doubt() {
        let f = Fake::new(13);
        f.offer(&["t-1"]);
        f.go_blind();
        f.lower(&["t-1"]).unwrap();
        f.blind.set(false);
        f.beads.borrow_mut().retain(|b| b.id != "t-1");
        assert_eq!(f.read().answers[0].tasks["t-1"], Outcome::Gone);
        assert_eq!(f.logged(Outcome::Gone), ["t-1"]);
    }

    #[test]
    fn an_undo_that_stops_partway_can_be_pressed_again() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        f.lower(&["t-1", "t-2"]).unwrap();
        f.stops_after.set(Some(1));
        assert!(f.undo().is_err());
        assert_eq!(f.read().answers[0].tasks["t-2"], Outcome::Lowered);
        f.stops_after.set(None);
        assert!(f.undo().unwrap().answers.is_empty());
        assert_eq!(f.logged(Outcome::Restored), ["t-1", "t-2"]);
        assert_eq!(f.logged(Outcome::Lowered), ["t-1", "t-2"], "each once");
        assert_eq!(f.priority("t-2"), Some(0));
    }

    #[test]
    fn each_answer_keeps_its_own_undo() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3"]);
        f.keep(&["t-1"]);
        let v = f.lower(&["t-2", "t-3"]).unwrap();
        assert_eq!(v.answers.len(), 2);
        let first = v.answers[0].id;
        let v = f.with(|d, t| undo(d, "p", first, t)).unwrap();
        assert_eq!(super::ids(&v.rows), [""; 0], "ten are Urgent now");
        assert_eq!(v.answers[0].kind, Kind::Lowered);
        assert_eq!(super::ids(&f.undo().unwrap().rows), ["t-1"]);
    }

    #[test]
    fn a_press_cut_short_by_a_crash_is_settled_by_the_next_look() {
        let f = Fake::new(13);
        f.offer(&["t-1"]);
        let at_the_write = RefCell::new(None);
        f.with(|dir, t| {
            let set = |ids: &[String], p: u8| {
                *at_the_write.borrow_mut() = Some(load(dir, "p").unwrap());
                (t.set)(ids, p)
            };
            lower(dir, "p", &["t-1".to_string()], &Tracker { set: &set, ..*t }).unwrap();
        });
        let saved = at_the_write.into_inner().unwrap();
        assert_eq!(saved.answers[0].tasks["t-1"], Outcome::Unsure);
        f.with(|dir, _| save(dir, "p", &saved)).unwrap();
        assert_eq!(f.read().answers[0].tasks["t-1"], Outcome::Lowered);
        // The list was answered, so a short new one waits its week.
        f.later(DAY);
        assert_eq!(f.offer(&["t-2"]), [""; 0]);
    }

    #[test]
    fn a_kept_task_isnt_listed_for_seven_days() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        assert_eq!(super::ids(&f.keep(&["t-1"]).rows), ["t-2"]);
        assert!(f.writes.borrow().is_empty());
        f.later(7 * DAY - HOUR);
        assert_eq!(f.offer(&["t-1", "t-2"]), ["t-2"]);
        f.later(DAY);
        assert_eq!(f.offer(&["t-1", "t-2"]), ["t-1", "t-2"]);
        // Undo lists it again at once, and with it kept the list was answered.
        f.keep(&["t-1", "t-2"]);
        assert!(f.read().rows.is_empty());
        assert_eq!(f.undo().unwrap().rows.len(), 2);
    }

    #[test]
    fn nothing_changes_when_nobody_answers_and_a_new_list_waits_a_day() {
        let f = Fake::new(12);
        assert_eq!(f.offer(&["t-1"]), ["t-1"]);
        f.later(DAY - HOUR);
        assert_eq!(
            f.offer(&["t-1", "t-2"]),
            ["t-1"],
            "the list stands for a day"
        );
        f.later(HOUR);
        assert_eq!(f.offer(&["t-1", "t-2"]), ["t-1", "t-2"]);
        f.later(30 * DAY);
        f.read();
        assert!(f.writes.borrow().is_empty());
        assert_eq!(f.priority("t-1"), Some(0));
    }

    #[test]
    fn after_an_answer_a_short_list_waits_a_week_and_a_long_one_a_day() {
        let f = Fake::new(20);
        f.offer(&["t-1"]);
        f.lower(&["t-1"]).unwrap();
        f.later(DAY);
        assert_eq!(f.offer(&["t-2", "t-3", "t-4", "t-5"]), [""; 0]);
        assert_eq!(f.offer(&["t-2", "t-3", "t-4", "t-5", "t-6"]).len(), 5);
        let f = Fake::new(20);
        f.offer(&["t-1"]);
        f.keep(&["t-1"]);
        f.later(7 * DAY);
        assert_eq!(f.offer(&["t-2"]), ["t-2"]);
    }

    #[test]
    fn keeping_one_of_a_list_that_is_hidden_doesnt_answer_the_rest() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3"]);
        for id in ["t-11", "t-12"] {
            f.edit(id, |b| b.status = "closed".into());
        }
        assert!(f.keep(&["t-1"]).rows.is_empty());
        for id in ["t-11", "t-12"] {
            f.edit(id, |b| b.status = "open".into());
        }
        f.later(DAY);
        assert_eq!(f.offer(&["t-1", "t-2"]), ["t-2"]);
    }

    #[test]
    fn undo_lasts_a_day_and_a_clock_set_back_holds_nothing_up() {
        let f = Fake::new(12);
        f.offer(&["t-1"]);
        f.lower(&["t-1"]).unwrap();
        f.later(DAY - HOUR);
        assert_eq!(f.read().answers.len(), 1);
        f.later(HOUR);
        assert!(f.read().answers.is_empty());
        assert!(f.undo().is_err());
        assert_eq!(f.priority("t-1"), Some(1));

        let f = Fake::new(12);
        f.later(30 * DAY);
        f.offer(&["t-1"]);
        f.now.set(NOW);
        assert_eq!(f.offer(&["t-2"]), ["t-2"]);
    }

    #[test]
    fn a_removed_projects_list_goes() {
        let f = Fake::new(12);
        f.offer(&["t-1"]);
        forget_project(f.dir.path(), "p").unwrap();
        assert!(!file(f.dir.path(), "p").exists());
        forget_project(f.dir.path(), "p").unwrap();
    }

    #[test]
    fn a_project_in_this_macs_beads_gets_a_list_and_one_on_another_mac_doesnt() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("here");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = folder.to_str().unwrap();
        let old = stamp(crate::chat::now_ms() - 2 * DAY);
        let list: Vec<_> = (1..=11)
            .map(|i| {
                serde_json::json!({"id": format!("p-{i}"), "status": "open", "issue_type": "task",
                    "priority": 0, "comment_count": 0, "updated_at": old})
            })
            .collect();
        let named = ["p-1".to_string(), "p-2".into()];
        let seen = |p: &Project| {
            let saved = Saved {
                free: named.iter().map(|id| (id.clone(), 0)).collect(),
                looked_at: Some(crate::chat::now_ms()),
                ..Default::default()
            };
            save(rig.bridge.store().dir(), &p.id, &saved).unwrap();
        };
        std::fs::write(
            root.join("list.json"),
            serde_json::to_string(&list).unwrap(),
        )
        .unwrap();
        let look = |p: &Project| at(&rig.bridge, p, false, |d, t| look(d, &p.id, &named, t));

        let here = rig.project(crate::store::LOCAL, "chef", folder);
        seen(&here);
        assert_eq!(super::ids(&look(&here).unwrap().unwrap().rows), named);
        at(&rig.bridge, &here, true, |d, t| {
            lower(d, &here.id, &named, t)
        })
        .unwrap();
        let updates: Vec<_> = rig
            .calls()
            .into_iter()
            .filter(|c| c[0] == "update")
            .collect();
        assert_eq!(updates, [["update", "p-1", "p-2", "--priority", "1"]]);

        let there = rig.project("box", "chef", folder);
        assert_eq!(look(&there).unwrap(), None);

        // Nor one whose tasks moved to a server, where this Mac's bd is only a copy.
        let beads = Path::new(folder).join(".beads");
        std::fs::create_dir_all(&beads).unwrap();
        std::fs::write(beads.join("config.yaml"), crate::project_tasks::LOCK).unwrap();
        assert_eq!(look(&here).unwrap(), None);
    }
}
