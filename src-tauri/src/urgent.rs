//! Keeps Urgent rare: when more than `MANY` of a project's open tasks are Urgent, the Inbox lists
//! those nothing has happened on lately, and lowers them to High only when the host presses the
//! button. The host can keep any of them, or all, and undo either.
//!
//! The window offers the tasks the Board's own rules hold for no other reason (`fits` in
//! `src/urgentLogic.ts`); this decides which of them have been quiet, and keeps the list, what was
//! kept and the last day's answers in `urgent/<project>.json` on this Mac. Only a project whose tasks are
//! in Beads on this Mac's own tracker gets a list: others don't say enough to call a task quiet.

use crate::beads::{Bead, LastTimes};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{read_json, write_json, Project};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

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
    /// When something last happened on it: a change or a comment.
    pub quiet_since: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Lowered,
    /// Saved before the change is asked for, and left when it can't be told whether it was made.
    Unsure,
    /// It wasn't lowered: it changed after it was listed, or the tracker refused.
    Left,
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
    /// Task id → when it was kept.
    kept: BTreeMap<String, u64>,
    /// When the last list was answered to its end.
    answered_at: Option<u64>,
    /// The answers that can still be undone, oldest first.
    answers: Vec<Answer>,
}

impl Saved {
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
}

static WORKING: Mutex<()> = Mutex::new(());

/// Held across each step, so two windows' presses don't overlap.
fn working() -> MutexGuard<'static, ()> {
    WORKING.lock().unwrap_or_else(|e| e.into_inner())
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

/// When something last happened on `b`; none when that can't be told.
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
            })
        })
        .collect()
}

fn ids(rows: &[Row]) -> Vec<String> {
    rows.iter().map(|r| r.id.clone()).collect()
}

fn view(t: &Tracker, all: &[Bead], saved: &Saved) -> View {
    let now = (t.now)();
    let urgent = all.iter().filter(|b| is_urgent(b, now)).count();
    let rows = if urgent > MANY {
        // A row leaves the list as soon as anything happens on its task.
        let current = rows_now(t, all, &ids(&saved.rows));
        let listed = saved.rows.iter().filter(|r| current.contains(r));
        listed.cloned().collect()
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
/// holds for no other reason: those that have been quiet long enough and weren't kept lately.
pub fn look(dir: &Path, project: &str, ids: &[String], t: &Tracker) -> Result<View> {
    let _working = working();
    let mut saved = load(dir, project)?;
    let all = (t.list)()?;
    let now = (t.now)();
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
}

/// Keep `ids` Urgent as the host: they leave the list, and aren't listed again for `KEEP`.
pub fn keep(dir: &Path, project: &str, ids: &[String], t: &Tracker) -> Result<View> {
    let _working = working();
    let mut saved = load(dir, project)?;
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
    let v = view(t, &(t.list)()?, &saved);
    if v.rows.is_empty() {
        saved.answered_at = Some(now);
    }
    save(dir, project, &saved)?;
    Ok(v)
}

/// What a change that was asked for did, by the tasks as they were read after it.
fn settle(all: &[Bead], tasks: &mut BTreeMap<String, Outcome>) {
    for (id, outcome) in tasks.iter_mut().filter(|(_, o)| **o == Outcome::Unsure) {
        match all.iter().find(|b| b.id == *id).and_then(|b| b.priority) {
            Some(1) => *outcome = Outcome::Lowered,
            Some(_) => *outcome = Outcome::Left,
            None => {}
        }
    }
}

fn with(tasks: &BTreeMap<String, Outcome>, outcome: Outcome) -> Vec<String> {
    let named = tasks.iter().filter(|(_, o)| **o == outcome);
    named.map(|(id, _)| id.clone()).collect()
}

/// Lower the listed tasks named in `shown` to High, as the host. One that changed since it was
/// listed is left. The tasks are saved as unsure before the change is asked for, so after a crash
/// or a tracker that didn't answer, Undo looks at them again rather than taking them for unchanged.
/// Returns the tasks lowered too.
pub fn lower(
    dir: &Path,
    project: &str,
    shown: &[String],
    t: &Tracker,
) -> Result<(View, Vec<String>)> {
    let _working = working();
    let mut saved = load(dir, project)?;
    let all = (t.list)()?;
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
        let same = current.contains(r);
        let outcome = if same { Outcome::Unsure } else { Outcome::Left };
        tasks.insert(r.id.clone(), outcome);
    }
    let to = with(&tasks, Outcome::Unsure);
    let now = (t.now)();
    saved.answered(Kind::Lowered, now, pressed, tasks);
    save(dir, project, &saved)?;
    if !to.is_empty() {
        // Whether it worked is read back below, whatever it says.
        if let Err(e) = (t.set)(&to, 1) {
            crate::applog::write(&format!("lowering Urgent tasks in {project}: {e}"));
        }
    }
    let after = (t.list)();
    let answer = saved.answers.last_mut().expect("just added");
    if let Ok(after) = &after {
        settle(after, &mut answer.tasks);
    }
    let lowered = with(&answer.tasks, Outcome::Lowered);
    let v = view(t, after.as_ref().unwrap_or(&all), &saved);
    if v.rows.is_empty() {
        saved.answered_at = Some(now);
    }
    save(dir, project, &saved)?;
    Ok((v, lowered))
}

/// Take back answer `id`. Tasks it lowered that are still High are Urgent again, and aren't listed
/// for `KEEP`; kept ones are listed again. An answer stays while a task of it couldn't be made
/// Urgent again. Returns the tasks made Urgent again too.
pub fn undo(dir: &Path, project: &str, id: u64, t: &Tracker) -> Result<(View, Vec<String>)> {
    let _working = working();
    let mut saved = load(dir, project)?;
    let now = (t.now)();
    let found = (saved.answers.iter()).position(|a| a.id == id && !past(a.at, DAY, now));
    let Some(i) = found else {
        return Err(BridgeError::Refused(
            "There's nothing to undo here any more.".into(),
        ));
    };
    let mut answer = saved.answers.remove(i);
    let mut all = (t.list)()?;
    let mut restored = Vec::new();
    match answer.kind {
        Kind::Kept => {
            for r in &answer.rows {
                saved.kept.remove(&r.id);
            }
            saved.rows.append(&mut answer.rows);
            saved.answered_at = None;
        }
        Kind::Lowered => {
            settle(&all, &mut answer.tasks);
            let mut to = with(&answer.tasks, Outcome::Lowered);
            to.retain(|id| all.iter().any(|b| b.id == *id && b.priority == Some(1)));
            if !to.is_empty() {
                let done = (t.set)(&to, 0);
                all = (t.list)()?;
                for id in to {
                    if all.iter().any(|b| b.id == id && b.priority == Some(0)) {
                        answer.tasks.insert(id.clone(), Outcome::Restored);
                        saved.kept.insert(id.clone(), now);
                        restored.push(id);
                    }
                }
                if let Err(e) = done {
                    crate::applog::write(&format!("undoing lowered tasks in {project}: {e}"));
                    saved.answers.insert(i, answer);
                }
            }
        }
    }
    save(dir, project, &saved)?;
    Ok((view(t, &all, &saved), restored))
}

/// Forget a removed project's list and what was kept.
pub fn forget_project(dir: &Path, project: &str) -> std::io::Result<()> {
    let _working = working();
    match std::fs::remove_file(file(dir, project)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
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
        now: Cell<u64>,
        /// How many of the tasks in a write it makes before it fails; every one when none.
        stops_after: Cell<Option<usize>>,
        blind: Cell<bool>,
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
                now: Cell::new(NOW),
                stops_after: Cell::new(None),
                blind: Cell::new(false),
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
                if made < ids.len() {
                    return Err(BridgeError::Timeout("bd".into()));
                }
                Ok(())
            };
            f(
                self.dir.path(),
                &Tracker {
                    list: &|| {
                        if self.blind.get() && !self.writes.borrow().is_empty() {
                            return Err(BridgeError::Timeout("bd".into()));
                        }
                        Ok(self.beads.borrow().clone())
                    },
                    comments: &|_, _| self.comments.borrow().clone(),
                    set: &set,
                    now: &|| self.now.get(),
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
        fn later(&self, ms: u64) {
            self.now.set(self.now.get() + ms);
        }
        fn offer(&self, ids: &[&str]) -> Vec<String> {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            super::ids(&self.with(|d, t| look(d, "p", &ids, t)).unwrap().rows)
        }
        fn read(&self) -> View {
            self.with(|d, t| look(d, "p", &[], t)).unwrap()
        }
        fn lower(&self, ids: &[&str]) -> Result<(View, Vec<String>)> {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            self.with(|d, t| lower(d, "p", &ids, t))
        }
        fn keep(&self, ids: &[&str]) -> View {
            let ids: Vec<String> = ids.iter().map(|s| s.to_string()).collect();
            self.with(|d, t| keep(d, "p", &ids, t)).unwrap()
        }
        /// Undo the newest answer.
        fn undo(&self) -> Result<(View, Vec<String>)> {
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
    }

    #[test]
    fn the_press_lowers_only_what_was_shown_and_undo_restores_it() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3", "t-4"]);
        f.edit("t-2", |b| b.assignee = Some("wren".into()));
        // t-9 was never listed, and t-4 wasn't on the card pressed.
        let (v, lowered) = f.lower(&["t-1", "t-2", "t-3", "t-9"]).unwrap();
        assert_eq!(lowered, ["t-1", "t-3"]);
        assert_eq!(
            *f.writes.borrow(),
            [(vec!["t-1".to_string(), "t-3".into()], 1)]
        );
        assert_eq!(v.answers[0].tasks["t-2"], Outcome::Left);
        assert_eq!(f.priority("t-9"), Some(0));
        // One changed since is left as it is.
        f.edit("t-3", |b| b.priority = Some(2));
        let (_, restored) = f.undo().unwrap();
        assert_eq!(restored, ["t-1"]);
        assert_eq!((f.priority("t-1"), f.priority("t-3")), (Some(0), Some(2)));
        assert!(f.undo().is_err(), "once");
    }

    #[test]
    fn a_change_that_stops_partway_is_undone_as_far_as_it_got() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3"]);
        f.stops_after.set(Some(1));
        let (v, lowered) = f.lower(&["t-1", "t-2", "t-3"]).unwrap();
        assert_eq!(lowered, ["t-1"]);
        assert_eq!(v.answers[0].tasks["t-2"], Outcome::Left);

        // The tracker made it but can't be read back: nobody is told it went, and Undo finds out.
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        f.blind.set(true);
        let (v, lowered) = f.lower(&["t-1", "t-2"]).unwrap();
        assert!(lowered.is_empty());
        assert_eq!(v.answers[0].tasks["t-1"], Outcome::Unsure);
        f.blind.set(false);
        assert_eq!(f.undo().unwrap().1, ["t-1", "t-2"]);
        assert_eq!(f.priority("t-1"), Some(0));
    }

    #[test]
    fn an_undo_that_stops_partway_can_be_pressed_again() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2"]);
        f.lower(&["t-1", "t-2"]).unwrap();
        f.stops_after.set(Some(1));
        let (v, restored) = f.undo().unwrap();
        assert_eq!(restored, ["t-1"]);
        assert_eq!(v.answers[0].tasks["t-2"], Outcome::Lowered);
        f.stops_after.set(None);
        assert_eq!(f.undo().unwrap().1, ["t-2"]);
        assert_eq!(f.priority("t-2"), Some(0));
    }

    #[test]
    fn each_answer_keeps_its_own_undo() {
        let f = Fake::new(12);
        f.offer(&["t-1", "t-2", "t-3"]);
        f.keep(&["t-1"]);
        let (v, _) = f.lower(&["t-2", "t-3"]).unwrap();
        assert_eq!(v.answers.len(), 2);
        let first = v.answers[0].id;
        let (v, _) = f.with(|d, t| undo(d, "p", first, t)).unwrap();
        assert_eq!(super::ids(&v.rows), [""; 0], "ten are Urgent now");
        assert_eq!(v.answers[0].kind, Kind::Lowered);
        assert_eq!(super::ids(&f.undo().unwrap().0.rows), ["t-1"]);
    }

    #[test]
    fn a_press_is_saved_before_the_tracker_is_asked() {
        let f = Fake::new(12);
        f.offer(&["t-1"]);
        let seen = RefCell::new(None);
        f.with(|dir, t| {
            let set = |ids: &[String], p: u8| {
                *seen.borrow_mut() = load(dir, "p").unwrap().answers.pop();
                (t.set)(ids, p)
            };
            lower(dir, "p", &["t-1".to_string()], &Tracker { set: &set, ..*t }).unwrap();
        });
        assert_eq!(seen.into_inner().unwrap().tasks["t-1"], Outcome::Unsure);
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
        assert_eq!(f.undo().unwrap().0.rows.len(), 2);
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
        std::fs::write(
            root.join("list.json"),
            serde_json::to_string(&list).unwrap(),
        )
        .unwrap();
        let named = ["p-1".to_string(), "p-2".into()];
        let look = |p: &Project| at(&rig.bridge, p, false, |d, t| look(d, &p.id, &named, t));

        let here = rig.project(crate::store::LOCAL, "chef", folder);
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
    }
}
