//! A limit the host can put, per project, on how many requests from other people each of its
//! agents on the host's own Claude or Codex sign-in takes in a day. There is none until the host
//! sets one in Project details, and with none nothing is counted or held.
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

/// The host's pick: a number a day per agent, or none.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    /// None is no limit, as it is until the host sets one.
    pub per_day: Option<u32>,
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

/// What Project details shows: the limit and how many changes it has had, for Undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    pub per_day: Option<u32>,
    pub changes: usize,
    pub can_undo: bool,
}

/// Why a change is refused when the limit changed since the window read it.
pub const CHANGED_SINCE: &str =
    "The limit changed since you opened Project details. Its current value is shown now.";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Counts {
    day: String,
    /// project id → agent → requests taken that day.
    #[serde(default)]
    taken: BTreeMap<String, BTreeMap<String, u32>>,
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
        per_day: limit(dir, project)?.per_day,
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
    if after.per_day.is_some_and(|n| n == 0 || n > MAX) {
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
    /// It doesn't go: the agent has taken `limit` today.
    Full { limit: u32 },
}

/// Count one more request from someone else to `cook` in `project` on `day` (the host's local
/// day, `YYYY-MM-DD`), unless it already took the limit. An error: nothing was counted, and the
/// request doesn't go.
pub fn take(dir: &Path, project: &str, cook: &str, day: &str) -> io::Result<Take> {
    take_marked(dir, project, cook, day, None)
}

/// `take` for message `id`, counted once however often it is asked for the same agent and day: a
/// message whose count was written just before the app stopped, and before the message says so,
/// isn't counted again.
pub fn take_for(dir: &Path, project: &str, cook: &str, day: &str, id: &str) -> io::Result<Take> {
    take_marked(dir, project, cook, day, Some(marker(project, id)))
}

/// The key, beside the projects' own in `Counts::taken`, that message `id`'s counts are marked
/// under. A project id is letters and digits, so no project has it, and a Yoke that doesn't know
/// it leaves it alone.
fn marker(project: &str, id: &str) -> String {
    format!("{project}#{id}")
}

fn take_marked(
    dir: &Path,
    project: &str,
    cook: &str,
    day: &str,
    mark: Option<String>,
) -> io::Result<Take> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(limit) = limit(dir, project)?.per_day else {
        return Ok(Take::Go);
    };
    let path = dir.join(COUNTS);
    let mut counts: Counts = read_json(&path)?.unwrap_or_default();
    if counts.day != day {
        counts = Counts {
            day: day.into(),
            ..Counts::default()
        };
    }
    let marked = |m: &String| counts.taken.get(m).is_some_and(|a| a.contains_key(cook));
    if mark.as_ref().is_some_and(marked) {
        return Ok(Take::Go);
    }
    let n = (counts.taken.entry(project.into()).or_default())
        .entry(cook.into())
        .or_default();
    if *n >= limit {
        return Ok(Take::Full { limit });
    }
    *n += 1;
    if let Some(mark) = mark {
        (counts.taken.entry(mark).or_default()).insert(cook.into(), 1);
    }
    write_json(&path, &counts)?;
    Ok(Take::Go)
}

/// Take back one request counted by `take` for `cook` on `day`, when it then didn't go. A
/// failure leaves it counted: the safe side.
pub fn give_back(dir: &Path, project: &str, cook: &str, day: &str) -> io::Result<()> {
    give_back_marked(dir, project, cook, day, None)
}

/// Take back what `take_for` counted for message `id`: once, however often it is asked.
pub fn give_back_for(dir: &Path, project: &str, cook: &str, day: &str, id: &str) -> io::Result<()> {
    give_back_marked(dir, project, cook, day, Some(marker(project, id)))
}

fn give_back_marked(
    dir: &Path,
    project: &str,
    cook: &str,
    day: &str,
    mark: Option<String>,
) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(COUNTS);
    let Some(mut counts) = read_json::<Counts>(&path)? else {
        return Ok(());
    };
    let same_day = counts.day == day;
    if let Some(mark) = mark {
        let Some(agents) = counts.taken.get_mut(&mark).filter(|_| same_day) else {
            return Ok(());
        };
        if agents.remove(cook).is_none() {
            return Ok(());
        }
        if agents.is_empty() {
            counts.taken.remove(&mark);
        }
    }
    match (counts.taken.get_mut(project)).and_then(|p| p.get_mut(cook)) {
        Some(n) if same_day && *n > 0 => *n -= 1,
        _ => return Ok(()),
    }
    write_json(&path, &counts)
}

/// Whether `cook` in `project` already took the limit on `day`, read without counting; false
/// when that can't be read, so the caller's `take` says why.
pub fn full(dir: &Path, project: &str, cook: &str, day: &str) -> bool {
    let Ok(Limit {
        per_day: Some(limit),
    }) = limit(dir, project)
    else {
        return false;
    };
    let Ok(Some(counts)) = read_json::<Counts>(&dir.join(COUNTS)) else {
        return false;
    };
    let taken = counts.taken.get(project).and_then(|p| p.get(cook));
    counts.day == day && taken.is_some_and(|n| *n >= limit)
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
pub fn full_note(agent: &str, host: &str, limit: u32) -> String {
    let host = if host.trim().is_empty() {
        "the owner"
    } else {
        host
    };
    let requests = if limit == 1 { "request" } else { "requests" };
    format!(
        "{agent} has taken {limit} {requests} from other people today on {host}'s own subscription. It takes more tomorrow, or when {host} raises or turns off the limit in Project details."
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

    fn on(n: u32) -> Limit {
        Limit { per_day: Some(n) }
    }

    #[test]
    fn counts_to_the_limit_per_agent_and_starts_again_the_next_day() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(2), "Dana", 0).unwrap();
        set(d.path(), "q", on(2), "Dana", 0).unwrap();
        let day = "2026-12-20";
        assert_eq!(take(d.path(), "p", "eng1", day).unwrap(), Take::Go);
        assert_eq!(take(d.path(), "p", "eng1", day).unwrap(), Take::Go);
        assert_eq!(
            take(d.path(), "p", "eng1", day).unwrap(),
            Take::Full { limit: 2 }
        );
        // Another agent, and the same name in another project, have their own counts.
        assert_eq!(take(d.path(), "p", "eng2", day).unwrap(), Take::Go);
        assert_eq!(take(d.path(), "q", "eng1", day).unwrap(), Take::Go);
        assert!(full(d.path(), "p", "eng1", day));
        assert!(!full(d.path(), "p", "eng2", day));
        assert_eq!(take(d.path(), "p", "eng1", "2026-12-21").unwrap(), Take::Go);
        assert!(
            !full(d.path(), "p", "eng1", day),
            "the file now holds the next day"
        );
    }

    #[test]
    fn a_message_is_counted_and_given_back_once_however_often_it_is_asked() {
        let d = tempfile::tempdir().unwrap();
        let (dir, day) = (d.path(), "2026-12-20");
        set(dir, "p", on(2), "Dana", 0).unwrap();
        for _ in 0..3 {
            assert_eq!(take_for(dir, "p", "eng1", day, "01A").unwrap(), Take::Go);
        }
        // One place is left, and one after the message's is given back, asked twice.
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        give_back_for(dir, "p", "eng1", day, "01A").unwrap();
        assert_eq!(take(dir, "p", "eng1", day).unwrap(), Take::Go);
        assert_eq!(take_for(dir, "p", "eng1", day, "01B").unwrap(), Take::Go);
        let full = Take::Full { limit: 2 };
        assert_eq!(take_for(dir, "p", "eng1", day, "01A").unwrap(), full);
        assert_eq!(take(dir, "p", "eng1", day).unwrap(), full);
        // Counted already, so it goes even with the day full.
        assert_eq!(take_for(dir, "p", "eng1", day, "01B").unwrap(), Take::Go);
        // Yesterday's isn't taken from today's.
        let next = "2026-12-21";
        assert_eq!(take(dir, "p", "eng1", next).unwrap(), Take::Go);
        give_back_for(dir, "p", "eng1", day, "01B").unwrap();
        assert_eq!(take(dir, "p", "eng1", next).unwrap(), Take::Go);
        assert_eq!(take(dir, "p", "eng1", next).unwrap(), full);
    }

    #[test]
    fn with_no_limit_set_nothing_is_counted_and_an_unreadable_count_holds_nothing() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(limit(d.path(), "p").unwrap(), Limit { per_day: None });
        for _ in 0..200 {
            assert_eq!(take(d.path(), "p", "eng1", "2026-12-20").unwrap(), Take::Go);
        }
        assert!(!d.path().join(COUNTS).exists(), "nothing was counted");
        std::fs::write(d.path().join(COUNTS), "not json").unwrap();
        assert_eq!(take(d.path(), "p", "eng1", "2026-12-20").unwrap(), Take::Go);
        assert!(!full(d.path(), "p", "eng1", "2026-12-20"));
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
        assert_eq!(take(d.path(), "p", "eng1", day).unwrap(), Take::Go);
        assert_eq!(
            take(d.path(), "p", "eng1", day).unwrap(),
            Take::Full { limit: 1 }
        );
        for _ in 0..5 {
            assert_eq!(take(d.path(), "q", "eng1", day).unwrap(), Take::Go);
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
        assert_eq!(limit(d.path(), "p").unwrap(), Limit { per_day: None });
    }

    #[test]
    fn a_request_given_back_frees_its_place_that_day_only() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(1), "Dana", 0).unwrap();
        let day = "2026-12-20";
        assert_eq!(take(d.path(), "p", "eng1", day).unwrap(), Take::Go);
        give_back(d.path(), "p", "eng1", "2026-12-19").unwrap();
        assert!(
            full(d.path(), "p", "eng1", day),
            "another day's give-back changes nothing"
        );
        give_back(d.path(), "p", "eng1", day).unwrap();
        assert_eq!(take(d.path(), "p", "eng1", day).unwrap(), Take::Go);
    }

    #[test]
    fn a_limit_turned_off_counts_nothing_more() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(1), "Dana", 0).unwrap();
        assert_eq!(take(d.path(), "p", "eng1", "2026-12-20").unwrap(), Take::Go);
        set(d.path(), "p", Limit { per_day: None }, "Dana", 1).unwrap();
        for _ in 0..60 {
            assert_eq!(take(d.path(), "p", "eng1", "2026-12-20").unwrap(), Take::Go);
        }
    }

    #[test]
    fn each_change_is_logged_and_undone() {
        let d = tempfile::tempdir().unwrap();
        let v = set(d.path(), "p", on(5), "Dana", 0).unwrap();
        assert_eq!((v.per_day, v.changes), (Some(5), 1));
        assert_eq!(
            set(d.path(), "p", on(7), "Dana", 0).unwrap_err(),
            CHANGED_SINCE
        );
        assert!(set(d.path(), "p", on(0), "Dana", 1).is_err());
        let v = undo(d.path(), "p", "Dana", 1).unwrap();
        assert_eq!((v.per_day, v.changes), (None, 2));
        let log = history(d.path(), "p").unwrap();
        assert_eq!(log[0].after.per_day, Some(5));
        assert!(log[1].undo && log[1].before.per_day == Some(5));
    }

    #[test]
    fn a_count_that_cant_be_read_is_an_error_with_a_limit_on() {
        let d = tempfile::tempdir().unwrap();
        set(d.path(), "p", on(5), "Dana", 0).unwrap();
        std::fs::write(d.path().join(COUNTS), "not json").unwrap();
        assert!(take(d.path(), "p", "eng1", "2026-12-20").is_err());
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
}
