//! Limits the host can put, per project, on how many requests each of its agents on the host's own
//! Claude or Codex sign-in takes in a day from Admins, from Team leads and from Collaborators.
//! There is none until the host sets one in Settings, under Autonomy, and with none nothing is
//! counted or held. A limit saved before each role had its own (`per_day`) still holds everyone's
//! requests together, beside the roles' own, until the host turns it off.
//!
//! With a limit on, an invited person's request that goes to an agent counts once, when it goes:
//! with the host's Approve, or on its own when the agent lets it through. At the limit it isn't
//! sent: it stays held, with the reason, until the next day or until the host raises the limit or
//! turns it off. A limit guards what the host chose for their subscription, so when the count or
//! the limit can't be read or written, the request stays held too and says so.
//!
//! A project's limit is kept in `request-cap/<project>.json`, each change a line in
//! `request-cap/<project>.jsonl` with the limit before and after, so it can be undone. The counts
//! are kept in `request-counts.json`, for the host's local day only: any other day (the next one,
//! or an earlier one after the clock or time zone moved back) starts them all at nothing.

use std::collections::BTreeMap;
use std::io::{self, Write as _};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::room::RoomRole;
use crate::store::{read_json, write_json};

const DIR: &str = "request-cap";
const COUNTS: &str = "request-counts.json";

/// The most a host can pick; no limit is the way past it.
pub const MAX: u32 = 10_000;

/// `project`'s file with `ext` under `request-cap/`. A project id is letters and digits, as
/// `audit::path` takes it, so it can't name a file outside that folder.
fn path(dir: &Path, project: &str, ext: &str) -> io::Result<std::path::PathBuf> {
    if project.is_empty() || !project.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("bad project id: {project:?}"),
        ));
    }
    Ok(dir.join(DIR).join(format!("{project}.{ext}")))
}

fn file(dir: &Path, project: &str) -> io::Result<std::path::PathBuf> {
    path(dir, project, "json")
}

/// The history of `project`'s limit.
pub fn log_path(dir: &Path, project: &str) -> io::Result<std::path::PathBuf> {
    path(dir, project, "jsonl")
}

/// Held across each read, change and write of the files, so two can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// The host's picks: each a number a day per agent, or none, as it is until the host sets one.
/// A Yoke from before the roles' own refuses a file that has one, so it holds those requests.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    /// Everyone's requests together.
    #[serde(default)]
    pub per_day: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admins: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leads: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaborators: Option<u32>,
}

impl Limit {
    /// The limit on requests from people with `role`. A Viewer's, which goes only with the
    /// host's Approve, counts with Collaborators'.
    fn of(&self, role: RoomRole) -> Option<u32> {
        match role {
            RoomRole::Owner => self.admins,
            RoomRole::Lead => self.leads,
            RoomRole::Collaborator | RoomRole::Viewer => self.collaborators,
        }
    }

    /// Whether requests from people with `role` are counted at all.
    pub fn counts(&self, role: RoomRole) -> bool {
        self.per_day.is_some() || self.of(role).is_some()
    }

    /// The limit that `total` requests from everyone, `own` of them from people with `role`,
    /// have reached.
    fn reached(&self, role: RoomRole, total: u32, own: u32) -> Option<Take> {
        if let Some(limit) = self.of(role).filter(|n| own >= *n) {
            let from = group(role);
            return Some(Take::Full { limit, from });
        }
        let limit = self.per_day.filter(|n| total >= *n)?;
        let from = "other people";
        Some(Take::Full { limit, from })
    }
}

/// The people a role's limit is on, as the host and the sender read it.
fn group(role: RoomRole) -> &'static str {
    match role {
        RoomRole::Owner => "Admins",
        RoomRole::Lead => "Team leads",
        RoomRole::Collaborator | RoomRole::Viewer => "Collaborators",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Logged {
    pub at: u64,
    pub by: String,
    pub before: Limit,
    pub after: Limit,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undo: bool,
}

/// What Settings shows: the limits and how many changes they have had, for Undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    pub limit: Limit,
    pub changes: usize,
    pub can_undo: bool,
}

/// Why a change is refused when the limit changed since the window read it.
pub const CHANGED_SINCE: &str =
    "The limits changed since you opened Settings. Their current values are shown now.";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    day: String,
    /// project id → agent → requests taken that day.
    #[serde(default)]
    taken: BTreeMap<String, BTreeMap<String, u32>>,
    /// The same, for each group of people with a limit of its own: project id → agent → group.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    by_role: BTreeMap<String, BTreeMap<String, BTreeMap<String, u32>>>,
}

impl Counts {
    /// Requests `cook` in `project` took from everyone, and from people with `role`.
    fn taken(&self, project: &str, cook: &str, role: RoomRole) -> (u32, u32) {
        let total = self.taken.get(project).and_then(|p| p.get(cook));
        let own = (self.by_role.get(project))
            .and_then(|p| p.get(cook))
            .and_then(|c| c.get(group(role)));
        (total.copied().unwrap_or(0), own.copied().unwrap_or(0))
    }

    /// Save under `key`, a project or a message's mark, the requests `cook` took from everyone
    /// and, when `role` has a limit of its own, from people with it.
    fn put(&mut self, key: &str, cook: &str, role: RoomRole, total: u32, own: Option<u32>) {
        let taken = self.taken.entry(key.into()).or_default();
        taken.insert(cook.into(), total);
        if let Some(own) = own {
            let by_role = self.by_role.entry(key.into()).or_default();
            let by_role = by_role.entry(cook.into()).or_default();
            by_role.insert(group(role).into(), own);
        }
    }

    /// One request fewer for `cook` in `project`, and from the people in `group` when it is one.
    fn drop_one(&mut self, project: &str, cook: &str, group: Option<&str>) {
        let total = (self.taken.get_mut(project)).and_then(|p| p.get_mut(cook));
        let own = (self.by_role.get_mut(project))
            .and_then(|p| p.get_mut(cook))
            .and_then(|c| c.get_mut(group?));
        for n in [total, own].into_iter().flatten() {
            *n = n.saturating_sub(1);
        }
    }
}

/// `project`'s limit as saved, or none when the host never set one.
pub fn limit(dir: &Path, project: &str) -> io::Result<Limit> {
    Ok(read_json(&file(dir, project)?)?.unwrap_or_default())
}

fn history(dir: &Path, project: &str) -> io::Result<Vec<Logged>> {
    let text = match std::fs::read_to_string(log_path(dir, project)?) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    (text.lines())
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e)))
        .collect()
}

pub fn view(dir: &Path, project: &str) -> io::Result<View> {
    let changes = history(dir, project)?.len();
    Ok(View {
        limit: limit(dir, project)?,
        changes,
        can_undo: changes > 0,
    })
}

fn record(dir: &Path, project: &str, after: Limit, by: &str, undo: bool) -> io::Result<()> {
    let before = limit(dir, project)?;
    if before == after {
        return Ok(());
    }
    // The history line first: one that can't be written leaves the limit as it was, so Undo
    // never misses a change.
    let line = Logged {
        at: crate::chat::now_ms(),
        by: by.into(),
        before,
        after,
        undo,
    };
    std::fs::create_dir_all(dir.join(DIR))?;
    let mut f =
        (std::fs::OpenOptions::new().create(true).append(true)).open(log_path(dir, project)?)?;
    writeln!(
        f,
        "{}",
        serde_json::to_string(&line).map_err(io::Error::other)?
    )?;
    write_json(&file(dir, project)?, &after)
}

/// Save `after` as `project`'s limit as `by`, if it has had `expect` changes.
pub fn set(
    dir: &Path,
    project: &str,
    after: Limit,
    by: &str,
    expect: usize,
) -> Result<View, String> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let picks = [
        after.per_day,
        after.admins,
        after.leads,
        after.collaborators,
    ];
    if picks.iter().flatten().any(|n| *n == 0 || *n > MAX) {
        return Err(format!("Pick a number from 1 to {MAX}, or No limit."));
    }
    if history(dir, project).map_err(|e| e.to_string())?.len() != expect {
        return Err(CHANGED_SINCE.into());
    }
    record(dir, project, after, by, false).map_err(|e| e.to_string())?;
    view(dir, project).map_err(|e| e.to_string())
}

/// Put `project`'s limit back as it was before its last change, as `by`.
pub fn undo(dir: &Path, project: &str, by: &str, expect: usize) -> Result<View, String> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let log = history(dir, project).map_err(|e| e.to_string())?;
    if log.len() != expect {
        return Err(CHANGED_SINCE.into());
    }
    let last = log.last().ok_or("There's no change to undo")?;
    record(dir, project, last.before, by, true).map_err(|e| e.to_string())?;
    view(dir, project).map_err(|e| e.to_string())
}

/// What the gate does with one more request to an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Take {
    /// Counted; it goes.
    Go,
    /// It doesn't go: the agent has taken `limit` today from `from`.
    Full { limit: u32, from: &'static str },
}

/// The counts a request raised, for `give_back`: everyone's and, while its sender's role had a
/// limit of its own, that role's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Counted {
    group: Option<String>,
}

/// Count one more request from someone with `role` to `cook` in `project` on `day` (the host's
/// local day, `YYYY-MM-DD`), unless it already took a limit on them; with it, what is counted
/// for the request, if anything is. An error: nothing was counted, and the request doesn't go.
pub fn take(
    dir: &Path,
    project: &str,
    cook: &str,
    role: RoomRole,
    day: &str,
) -> io::Result<(Take, Option<Counted>)> {
    take_marked(dir, project, cook, role, day, None)
}

/// `take` for message `id`, counted once however often it is asked for the same agent and day: a
/// message whose count was written just before the app stopped, and before the message says so,
/// isn't counted again.
pub fn take_for(
    dir: &Path,
    project: &str,
    cook: &str,
    role: RoomRole,
    day: &str,
    id: &str,
) -> io::Result<(Take, Option<Counted>)> {
    take_marked(dir, project, cook, role, day, Some(marker(project, id)))
}

/// The key, beside the projects' own in `Counts`, that message `id`'s counts are marked under. A
/// project id is letters and digits, so no project has it, and a Yoke that doesn't know it leaves
/// it alone.
fn marker(project: &str, id: &str) -> String {
    format!("{project}#{id}")
}

fn take_marked(
    dir: &Path,
    project: &str,
    cook: &str,
    role: RoomRole,
    day: &str,
    mark: Option<String>,
) -> io::Result<(Take, Option<Counted>)> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let limit = limit(dir, project)?;
    if !limit.counts(role) {
        return Ok((Take::Go, None));
    }
    let path = dir.join(COUNTS);
    let mut counts: Counts = read_json(&path)?.unwrap_or_default();
    if counts.day != day {
        counts = Counts {
            day: day.into(),
            ..Counts::default()
        };
    }
    let marked = |m: &&String| counts.taken.get(*m).is_some_and(|a| a.contains_key(cook));
    if let Some(mark) = mark.as_ref().filter(marked) {
        let own = counts.by_role.get(mark).and_then(|p| p.get(cook));
        let group = own.and_then(|g| g.keys().next().cloned());
        return Ok((Take::Go, Some(Counted { group })));
    }
    let (total, own) = counts.taken(project, cook, role);
    if let Some(full) = limit.reached(role, total, own) {
        return Ok((full, None));
    }
    let own = limit.of(role).map(|_| own + 1);
    counts.put(project, cook, role, total + 1, own);
    if let Some(mark) = mark {
        counts.put(&mark, cook, role, 1, own.map(|_| 1));
    }
    write_json(&path, &counts)?;
    let group = own.map(|_| group(role).into());
    Ok((Take::Go, Some(Counted { group })))
}

/// Take back what `take` `counted` of one request to `cook` on `day`, when it then didn't go. A
/// failure leaves it counted: the safe side.
pub fn give_back(
    dir: &Path,
    project: &str,
    cook: &str,
    counted: &Counted,
    day: &str,
) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(COUNTS);
    let Some(mut counts) = read_json::<Counts>(&path)?.filter(|c| c.day == day) else {
        return Ok(());
    };
    counts.drop_one(project, cook, counted.group.as_deref());
    write_json(&path, &counts)
}

/// Take back what `take_for` counted for message `id`: once, however often it is asked, and from
/// the role's limit it was counted against, whatever role its sender has by now.
pub fn give_back_for(dir: &Path, project: &str, cook: &str, day: &str, id: &str) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(COUNTS);
    let Some(mut counts) = read_json::<Counts>(&path)?.filter(|c| c.day == day) else {
        return Ok(());
    };
    let mark = marker(project, id);
    let Some(agents) = counts.taken.get_mut(&mark) else {
        return Ok(());
    };
    if agents.remove(cook).is_none() {
        return Ok(());
    }
    if agents.is_empty() {
        counts.taken.remove(&mark);
    }
    let mut own = None;
    if let Some(agents) = counts.by_role.get_mut(&mark) {
        own = agents.remove(cook).and_then(|g| g.into_keys().next());
        if agents.is_empty() {
            counts.by_role.remove(&mark);
        }
    }
    counts.drop_one(project, cook, own.as_deref());
    write_json(&path, &counts)
}

/// Whether `cook` in `project` already took a limit on people with `role` on `day`, read without
/// counting; false when that can't be read, so the caller's `take` says why.
pub fn full(dir: &Path, project: &str, cook: &str, role: RoomRole, day: &str) -> bool {
    let Ok(limit) = limit(dir, project) else {
        return false;
    };
    let Ok(Some(counts)) = read_json::<Counts>(&dir.join(COUNTS)) else {
        return false;
    };
    let (total, own) = counts.taken(project, cook, role);
    counts.day == day && limit.reached(role, total, own).is_some()
}

/// The host's local day now, `YYYY-MM-DD`.
pub fn today() -> String {
    // SAFETY: localtime_r and strftime fill buffers this function owns, of the sizes given.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        let mut buf = [0u8; 16];
        let n = libc::strftime(
            buf.as_mut_ptr().cast(),
            buf.len(),
            c"%Y-%m-%d".as_ptr(),
            &tm,
        );
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }
}

/// Whether an agent run by `backend` (`claude`, `codex`, as its kitchen says) is on a personal
/// subscription sign-in. One whose backend isn't known counts as one, so the limit holds.
pub fn on_subscription(backend: Option<&str>) -> bool {
    backend.is_none_or(|b| matches!(b, "claude" | "codex"))
}

/// What the host and the sender read at the limit.
pub fn full_note(agent: &str, host: &str, limit: u32, from: &str) -> String {
    let host = if host.trim().is_empty() {
        "the owner"
    } else {
        host
    };
    let requests = if limit == 1 { "request" } else { "requests" };
    format!(
        "{agent} has taken {limit} {requests} from {from} today on {host}'s own subscription. It takes more tomorrow, or when {host} raises or turns off the limit in Settings, under Autonomy."
    )
}

/// What the host and the sender read when the count can't be read or written.
pub fn unread_note(agent: &str) -> String {
    format!(
        "Yoke couldn't check how many requests from other people {agent} took today, so this one waits. It goes once Yoke can check."
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use RoomRole::{Collaborator, Lead, Owner, Viewer};

    /// Whether a request goes, without what it counted.
    fn take(dir: &Path, p: &str, cook: &str, role: RoomRole, day: &str) -> io::Result<Take> {
        super::take(dir, p, cook, role, day).map(|(take, _)| take)
    }

    fn take_for(
        dir: &Path,
        p: &str,
        cook: &str,
        role: RoomRole,
        day: &str,
        id: &str,
    ) -> io::Result<Take> {
        super::take_for(dir, p, cook, role, day, id).map(|(take, _)| take)
    }

    fn on(n: u32) -> Limit {
        Limit {
            per_day: Some(n),
            ..Limit::default()
        }
    }

    #[test]
    fn counts_to_the_limit_per_agent_and_starts_again_the_next_day() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(2), "Dana", 0).unwrap();
        set(d.path(), "q", on(2), "Dana", 0).unwrap();
        let day = "2026-12-20";
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Go
        );
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Go
        );
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Full {
                limit: 2,
                from: "other people"
            }
        );
        // Another agent, and the same name in another project, have their own counts.
        assert_eq!(
            take(d.path(), "p", "eng2", Collaborator, day).unwrap(),
            Take::Go
        );
        assert_eq!(
            take(d.path(), "q", "eng1", Collaborator, day).unwrap(),
            Take::Go
        );
        assert!(full(d.path(), "p", "eng1", Collaborator, day));
        assert!(!full(d.path(), "p", "eng2", Collaborator, day));
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, "2026-12-21").unwrap(),
            Take::Go
        );
        assert!(
            !full(d.path(), "p", "eng1", Collaborator, day),
            "the file now holds the next day"
        );
    }

    #[test]
    fn a_message_is_counted_and_given_back_once_however_often_it_is_asked() {
        let d = tempfile::tempdir().unwrap();
        let (dir, day) = (d.path(), "2026-12-20");
        set(dir, "p", on(2), "Dana", 0).unwrap();
        for _ in 0..3 {
            assert_eq!(
                take_for(dir, "p", "eng1", Collaborator, day, "01A").unwrap(),
                Take::Go
            );
        }
        // One place is left, and one after the message's is given back, asked twice.
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        assert_eq!(take(dir, "p", "eng1", Collaborator, day).unwrap(), Take::Go);
        assert_eq!(
            take_for(dir, "p", "eng1", Collaborator, day, "01B").unwrap(),
            Take::Go
        );
        let full = Take::Full {
            limit: 2,
            from: "other people",
        };
        assert_eq!(
            take_for(dir, "p", "eng1", Collaborator, day, "01A").unwrap(),
            full
        );
        assert_eq!(take(dir, "p", "eng1", Collaborator, day).unwrap(), full);
        // Counted already, so it goes even with the day full.
        assert_eq!(
            take_for(dir, "p", "eng1", Collaborator, day, "01B").unwrap(),
            Take::Go
        );
        // Yesterday's isn't taken from today's.
        let next = "2026-12-21";
        assert_eq!(
            take(dir, "p", "eng1", Collaborator, next).unwrap(),
            Take::Go
        );
        give_back_for(dir, "p", "eng1", day, "01B").unwrap();
        assert_eq!(
            take(dir, "p", "eng1", Collaborator, next).unwrap(),
            Take::Go
        );
        assert_eq!(take(dir, "p", "eng1", Collaborator, next).unwrap(), full);
    }

    #[test]
    fn a_message_is_given_back_to_the_limit_of_the_role_it_was_counted_for() {
        let d = tempfile::tempdir().unwrap();
        let (dir, day) = (d.path(), "2026-12-20");
        let limits = Limit {
            admins: Some(1),
            collaborators: Some(1),
            ..Limit::default()
        };
        set(dir, "p", limits, "Dana", 0).unwrap();
        for _ in 0..2 {
            assert_eq!(
                take_for(dir, "p", "eng1", Collaborator, day, "01A").unwrap(),
                Take::Go
            );
        }
        assert_eq!(take(dir, "p", "eng1", Owner, day).unwrap(), Take::Go);
        // Its sender is an Admin by now: it is still counted once, and as a Collaborator's.
        let group = Some("Collaborators".into());
        assert_eq!(
            super::take_for(dir, "p", "eng1", Owner, day, "01A").unwrap(),
            (Take::Go, Some(Counted { group }))
        );
        assert!(full(dir, "p", "eng1", Collaborator, day));
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        assert!(!full(dir, "p", "eng1", Collaborator, day));
        assert!(full(dir, "p", "eng1", Owner, day));
        assert_eq!(take(dir, "p", "eng1", Collaborator, day).unwrap(), Take::Go);
        assert!(full(dir, "p", "eng1", Collaborator, day));
    }

    #[test]
    fn with_no_limit_set_nothing_is_counted_and_an_unreadable_count_holds_nothing() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(limit(d.path(), "p").unwrap(), Limit::default());
        for _ in 0..200 {
            assert_eq!(
                take(d.path(), "p", "eng1", Collaborator, "2026-12-20").unwrap(),
                Take::Go
            );
        }
        assert!(!d.path().join(COUNTS).exists(), "nothing was counted");
        std::fs::write(d.path().join(COUNTS), "not json").unwrap();
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, "2026-12-20").unwrap(),
            Take::Go
        );
        assert!(!full(d.path(), "p", "eng1", Collaborator, "2026-12-20"));
    }

    #[test]
    fn a_project_id_that_could_leave_the_folder_is_refused() {
        let d = tempfile::tempdir().unwrap();
        for bad in ["../x", "a/b", "", "."] {
            assert!(set(d.path(), bad, on(1), "Dana", 0).is_err(), "{bad:?}");
            assert!(limit(d.path(), bad).is_err(), "{bad:?}");
        }
        assert!(!d.path().join("x.json").exists());
    }

    #[test]
    fn a_limit_is_the_project_s_own() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(1), "Dana", 0).unwrap();
        assert_eq!(limit(d.path(), "q").unwrap().per_day, None);
        assert_eq!(view(d.path(), "q").unwrap().changes, 0);
        let day = "2026-12-20";
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Go
        );
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Full {
                limit: 1,
                from: "other people"
            }
        );
        for _ in 0..5 {
            assert_eq!(
                take(d.path(), "q", "eng1", Collaborator, day).unwrap(),
                Take::Go
            );
        }
    }

    #[test]
    fn a_change_whose_history_line_cant_be_written_leaves_the_limit_as_it_was() {
        let d = tempfile::tempdir().unwrap();
        // Readable, as set's own history check needs, but not appendable.
        let log = log_path(d.path(), "p").unwrap();
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log, "").unwrap();
        std::fs::set_permissions(&log, std::os::unix::fs::PermissionsExt::from_mode(0o444))
            .unwrap();
        assert!(set(d.path(), "p", on(7), "Dana", 0).is_err());
        assert_eq!(limit(d.path(), "p").unwrap(), Limit::default());
    }

    #[test]
    fn a_request_given_back_frees_its_place_that_day_only() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(1), "Dana", 0).unwrap();
        let day = "2026-12-20";
        let (_, counted) = super::take(d.path(), "p", "eng1", Collaborator, day).unwrap();
        let counted = counted.unwrap();
        give_back(d.path(), "p", "eng1", &counted, "2026-12-19").unwrap();
        assert!(
            full(d.path(), "p", "eng1", Collaborator, day),
            "another day's give-back changes nothing"
        );
        give_back(d.path(), "p", "eng1", &counted, day).unwrap();
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, day).unwrap(),
            Take::Go
        );
    }

    #[test]
    fn a_request_gives_back_only_the_counts_it_raised() {
        let d = tempfile::tempdir().unwrap();
        let (dir, day) = (d.path(), "2026-12-20");
        let both = Limit {
            collaborators: Some(2),
            ..on(5)
        };
        set(dir, "p", both, "Dana", 0).unwrap();
        for _ in 0..2 {
            assert_eq!(take(dir, "p", "eng1", Collaborator, day).unwrap(), Take::Go);
        }
        assert!(full(dir, "p", "eng1", Collaborator, day));
        // Counted under everyone's limit alone, then given back with the role's limit on again.
        set(dir, "p", on(5), "Dana", 1).unwrap();
        let (_, counted) = super::take(dir, "p", "eng1", Collaborator, day).unwrap();
        set(dir, "p", both, "Dana", 2).unwrap();
        give_back(dir, "p", "eng1", &counted.unwrap(), day).unwrap();
        let counts: Counts = read_json(&dir.join(COUNTS)).unwrap().unwrap();
        assert_eq!(counts.taken("p", "eng1", Collaborator), (2, 2));
        assert!(full(dir, "p", "eng1", Collaborator, day));
        // One the role's limit counted is given back to it, though that limit is off by then.
        let three = Limit {
            collaborators: Some(3),
            ..both
        };
        set(dir, "p", three, "Dana", 3).unwrap();
        let (_, counted) = super::take(dir, "p", "eng1", Collaborator, day).unwrap();
        set(dir, "p", on(5), "Dana", 4).unwrap();
        give_back(dir, "p", "eng1", &counted.unwrap(), day).unwrap();
        let counts: Counts = read_json(&dir.join(COUNTS)).unwrap().unwrap();
        assert_eq!(counts.taken("p", "eng1", Collaborator), (2, 2));
    }

    #[test]
    fn a_limit_turned_off_counts_nothing_more() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(1), "Dana", 0).unwrap();
        assert_eq!(
            take(d.path(), "p", "eng1", Collaborator, "2026-12-20").unwrap(),
            Take::Go
        );
        set(d.path(), "p", Limit::default(), "Dana", 1).unwrap();
        for _ in 0..60 {
            assert_eq!(
                take(d.path(), "p", "eng1", Collaborator, "2026-12-20").unwrap(),
                Take::Go
            );
        }
    }

    #[test]
    fn each_change_is_logged_and_undone() {
        let d = tempfile::tempdir().unwrap();
        let v = set(d.path(), "p", on(5), "Dana", 0).unwrap();
        assert_eq!((v.limit.per_day, v.changes), (Some(5), 1));
        assert_eq!(
            set(d.path(), "p", on(7), "Dana", 0).unwrap_err(),
            CHANGED_SINCE
        );
        assert!(set(d.path(), "p", on(0), "Dana", 1).is_err());
        let v = undo(d.path(), "p", "Dana", 1).unwrap();
        assert_eq!((v.limit.per_day, v.changes), (None, 2));
        let log = history(d.path(), "p").unwrap();
        assert_eq!(log[0].after.per_day, Some(5));
        assert!(log[1].undo && log[1].before.per_day == Some(5));
    }

    #[test]
    fn a_count_that_cant_be_read_is_an_error_with_a_limit_on() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(5), "Dana", 0).unwrap();
        std::fs::write(d.path().join(COUNTS), "not json").unwrap();
        assert!(take(d.path(), "p", "eng1", Collaborator, "2026-12-20").is_err());
    }

    #[test]
    fn only_a_backend_known_not_to_be_a_subscription_is_left_out() {
        assert!(on_subscription(Some("claude")));
        assert!(on_subscription(Some("codex")));
        assert!(on_subscription(None));
        assert!(!on_subscription(Some("grok")));
    }

    #[test]
    fn today_is_a_date() {
        let t = today();
        assert_eq!(t.len(), 10, "{t}");
        assert_eq!(&t[4..5], "-");
    }

    #[test]
    fn each_role_has_its_own_limit_and_count() {
        let d = tempfile::tempdir().unwrap();
        let by_role = Limit {
            leads: Some(2),
            collaborators: Some(1),
            ..Limit::default()
        };
        set(d.path(), "p", by_role, "Dana", 0).unwrap();
        let day = "2026-12-20";
        let ask = |role| take(d.path(), "p", "eng1", role, day).unwrap();
        let full_of = |limit, from| Take::Full { limit, from };
        assert_eq!(ask(Collaborator), Take::Go);
        assert_eq!(ask(Collaborator), full_of(1, "Collaborators"));
        assert_eq!(ask(Viewer), full_of(1, "Collaborators"));
        assert_eq!(ask(Lead), Take::Go);
        let (_, lead) = super::take(d.path(), "p", "eng1", Lead, day).unwrap();
        assert_eq!(ask(Lead), full_of(2, "Team leads"));
        for _ in 0..20 {
            assert_eq!(ask(Owner), Take::Go, "Admins have none");
        }
        let is_full = |role| full(d.path(), "p", "eng1", role, day);
        assert_eq!(
            [Owner, Lead, Collaborator].map(is_full),
            [false, true, true]
        );
        give_back(d.path(), "p", "eng1", &lead.unwrap(), day).unwrap();
        assert_eq!([Lead, Collaborator].map(is_full), [false, true]);
        let admins = Limit {
            admins: Some(1),
            ..by_role
        };
        set(d.path(), "p", admins, "Dana", 1).unwrap();
        assert_eq!(ask(Owner), Take::Go);
        assert_eq!(ask(Owner), full_of(1, "Admins"));
    }

    #[test]
    fn a_limit_saved_before_roles_still_holds_everyone_together_until_turned_off() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join(DIR)).unwrap();
        std::fs::write(file(d.path(), "p").unwrap(), r#"{"per_day":2}"#).unwrap();
        let day = "2026-12-20";
        let old = format!(r#"{{"day":"{day}","taken":{{"p":{{"eng1":1}}}}}}"#);
        std::fs::write(d.path().join(COUNTS), old).unwrap();
        let ask = |role| take(d.path(), "p", "eng1", role, day).unwrap();
        assert_eq!(ask(Owner), Take::Go);
        let together = Take::Full {
            limit: 2,
            from: "other people",
        };
        assert_eq!(
            [ask(Owner), ask(Collaborator)],
            [together.clone(), together.clone()]
        );
        // Nothing an older Yoke can't read is written until a role has its own.
        let counts = std::fs::read_to_string(d.path().join(COUNTS)).unwrap();
        assert!(!counts.contains("by_role"), "{counts}");
        // A role's own, however high, doesn't lift it; turning it off does.
        let both = Limit {
            admins: Some(50),
            ..on(2)
        };
        set(d.path(), "p", both, "Dana", 0).unwrap();
        assert_eq!(ask(Owner), together);
        let own = Limit {
            per_day: None,
            ..both
        };
        set(d.path(), "p", own, "Dana", 1).unwrap();
        assert_eq!(ask(Owner), Take::Go);
        let back = undo(d.path(), "p", "Dana", 2).unwrap();
        assert_eq!(back.limit, both);
    }

    #[test]
    fn no_role_takes_a_limit_out_of_range() {
        let d = tempfile::tempdir().unwrap();
        for n in [0, MAX + 1] {
            let none = Limit::default();
            let [mut a, mut b, mut c] = [none; 3];
            (a.admins, b.leads, c.collaborators) = (Some(n), Some(n), Some(n));
            for limit in [a, b, c, on(n)] {
                assert!(set(d.path(), "p", limit, "Dana", 0).is_err(), "{limit:?}");
            }
        }
    }
}
