//! Jobs in a project: Marketing and Engineering, each with a lead agent, its workers and the
//! rules they work by.
//!
//! The jobs live here, in Yoke's own folder (`jobs.json`), not in bd, the project's repository
//! or an agent's instructions: agents write those directly. Yoke's own paths to change them are
//! the owner's: the host's window, and an admitted Owner through the host's app (`OwnerAsk::Jobs`
//! in `room.rs`). An agent running as the same macOS user can still edit the file itself; the
//! log only shows changes made through Yoke.
//!
//! Each change is a line in `jobs.jsonl` with the job before and after, so it can be undone.
//! A job's `version` counts changes to its rules: what applied to a piece of work is told by it.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::bridge::{BridgeError, Result};
use crate::store::{read_json, write_json};

/// The jobs a project can turn on.
pub const JOBS: [&str; 2] = ["marketing", "engineering"];
const FILE: &str = "jobs.json";
/// What an unreadable one is renamed to, before the time it was.
pub(crate) const ASIDE: &str = "jobs.json.unreadable-";
pub const LOG: &str = "jobs.jsonl";

const MAX_RULES: usize = 20;
const MAX_TEXT: usize = 400;
const MAX_LABEL: usize = 64;
const MAX_PEOPLE: usize = 50;
/// An agent's name, a role or a rule id, in characters.
const MAX_NAME: usize = 64;

/// Why a change is refused when the job changed since the window read it.
pub const CHANGED_SINCE: &str =
    "Someone changed this job since you opened it. Its current rules are shown now";
/// Why nothing can be read or changed while the saved file isn't readable.
pub const UNREADABLE: &str = "The saved jobs can't be read. Start over to replace them; the unreadable file is kept beside it";

/// Why a message isn't sent while the saved jobs can't be read: its agent would work without
/// the rules the owner set.
pub const SEND_UNREADABLE: &str = "The project's jobs can't be read, so their rules can't go with this message. Open Project details → Set up jobs and start over before sending.";

/// Held across each read, change and write of the file, so two edits can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A job in a project.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    #[serde(default)]
    pub on: bool,
    /// The agent who leads it, by its name in the kitchen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workers: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<Rule>,
    /// Raised by every saved change to the rules. Set here, never by the window.
    #[serde(default)]
    pub version: u32,
}

/// One rule, in plain language.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    /// Stable across edits; given here to a new rule.
    #[serde(default)]
    pub id: String,
    pub text: String,
    /// What makes the rule checkable against the project's tasks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<Check>,
    /// A confirmed break stops the work. Only a rule with a check can block.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub blocking: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    /// The bead label that marks the work the rule is about.
    pub label: String,
    /// Who may do it: agents by kitchen role or by name.
    pub allowed: Vec<String>,
    /// What Yoke says when it refuses the work.
    pub fallback: String,
}

/// A project's jobs, and how many changes each has had: what an edit or Undo expects.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct View {
    pub jobs: BTreeMap<String, Job>,
    pub changes: BTreeMap<String, usize>,
}

/// Project id → job → the job.
type Saved = BTreeMap<String, BTreeMap<String, Job>>;

/// One change of a job.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub at: u64,
    pub by: String,
    pub before: Option<Job>,
    pub after: Option<Job>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undo: bool,
}

/// What a line of the log records besides a change of a job, under the rule's version then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Record {
    /// Yoke refused to give `bead` to `agent`, or to start it with them.
    Refused {
        bead: String,
        agent: String,
        rule: String,
        version: u32,
    },
    /// The owner let `bead` stay with `assignee` though the rule doesn't allow them.
    Accepted {
        bead: String,
        assignee: String,
        rule: String,
        version: u32,
    },
    /// The owner took back that acceptance: Undo of `Accepted`.
    Withdrawn {
        bead: String,
        assignee: String,
        rule: String,
        version: u32,
    },
}

/// A record from the log, with its job and when it was made (epoch ms).
#[derive(Debug, Clone, PartialEq)]
pub struct Noted {
    pub job: String,
    pub at: u64,
    pub record: Record,
}

/// A line of `jobs.jsonl`: a change, or a record with no job before or after.
#[derive(Serialize, Deserialize)]
struct Logged {
    project: String,
    job: String,
    #[serde(flatten)]
    change: Change,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    record: Option<Record>,
}

fn append(dir: &Path, line: &Logged) -> Result<()> {
    let line = serde_json::to_string(line).map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(())
}

/// Log `record` for `project`'s `job`, as `by`.
pub fn note(dir: &Path, project: &str, job: &str, by: &str, record: Record) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    append(
        dir,
        &Logged {
            project: project.to_string(),
            job: job.to_string(),
            change: Change {
                at: crate::chat::now_ms(),
                by: by.to_string(),
                before: None,
                after: None,
                undo: false,
            },
            record: Some(record),
        },
    )
}

/// `project`'s refusals and accepted exceptions, oldest first.
pub fn records(dir: &Path, project: &str) -> Result<Vec<Noted>> {
    Ok(lines(dir)?
        .into_iter()
        .filter(|l| l.project == project)
        .filter_map(|l| {
            Some(Noted {
                job: l.job,
                at: l.change.at,
                record: l.record?,
            })
        })
        .collect())
}

fn read(dir: &Path) -> Result<Saved> {
    read_json(&dir.join(FILE))
        .map(Option::unwrap_or_default)
        .map_err(|e| {
            eprintln!("yoke: reading jobs: {e}");
            BridgeError::Refused(UNREADABLE.into())
        })
}

/// `project`'s jobs, with each one's change count.
pub fn view(dir: &Path, project: &str) -> Result<View> {
    let jobs = read(dir)?.remove(project).unwrap_or_default();
    let mut changes = BTreeMap::new();
    for job in JOBS {
        let n = history(dir, project, job)?.len();
        if n > 0 {
            changes.insert(job.to_string(), n);
        }
    }
    Ok(View { jobs, changes })
}

/// `project`'s jobs that are turned on, read afresh for each message, so a rule changed since
/// the last one applies from the next.
pub fn for_ticket(dir: &Path, project: &str) -> std::result::Result<BTreeMap<String, Job>, String> {
    let mut jobs = read(dir)
        .map_err(|_| SEND_UNREADABLE.to_string())?
        .remove(project)
        .unwrap_or_default();
    jobs.retain(|_, j| j.on);
    Ok(jobs)
}

/// What a room sends of `project`'s jobs with its agents: nothing for a project that never had a
/// job, so it looks as before; else the jobs and their change counts, even with every job undone,
/// or an Owner's next edit would expect the wrong count.
pub fn shared(dir: &Path, project: &str) -> Result<Option<View>> {
    let v = view(dir, project)?;
    Ok((!v.jobs.is_empty() || !v.changes.is_empty()).then_some(v))
}

/// Save `after` as `project`'s `job`, as `by`, if the job has had `expect` changes: an edit from
/// a stale view changes nothing. The project's jobs after it.
pub fn set(
    dir: &Path,
    project: &str,
    job: &str,
    after: Job,
    by: &str,
    expect: usize,
) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    if history(dir, project, job)?.len() != expect {
        return Err(BridgeError::Refused(CHANGED_SINCE.into()));
    }
    record(dir, project, job, Some(after), by, false)?;
    view(dir, project)
}

/// Put back `job` as it was before its last change, as `by`, if it has had `expect` changes
/// (that last one being the newest). The project's jobs after it.
pub fn undo(dir: &Path, project: &str, job: &str, by: &str, expect: usize) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let log = history(dir, project, job)?;
    if log.len() != expect {
        return Err(BridgeError::Refused(CHANGED_SINCE.into()));
    }
    let last = log
        .last()
        .ok_or_else(|| BridgeError::Refused("There's no change to undo".into()))?;
    record(dir, project, job, last.before.clone(), by, true)?;
    view(dir, project)
}

/// Move an unreadable `jobs.json` aside, so jobs can be set again from nothing. The old file
/// is kept beside it, named for when it was moved.
pub fn start_over(dir: &Path) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    if read_json::<Saved>(&path).is_ok() {
        return Ok(());
    }
    let aside = dir.join(format!("{ASIDE}{}", crate::chat::now_ms()));
    std::fs::rename(&path, aside)?;
    Ok(())
}

fn record(
    dir: &Path,
    project: &str,
    job: &str,
    after: Option<Job>,
    by: &str,
    undo: bool,
) -> Result<()> {
    if !JOBS.contains(&job) {
        return Err(BridgeError::Invalid(format!("{job} isn't a job Yoke has")));
    }
    let path = dir.join(FILE);
    let mut saved = read(dir)?;
    let jobs = saved.entry(project.to_string()).or_default();
    let before = jobs.get(job).cloned();
    let after = match after {
        Some(a) => {
            let others: Vec<&Job> = jobs
                .iter()
                .filter(|(k, _)| *k != job)
                .map(|(_, j)| j)
                .collect();
            Some(checked(a, before.as_ref(), &others)?)
        }
        None => None,
    }
    // A job that is off with nothing set, and never had rules, is the same as none.
    .filter(|j| *j != Job::default());
    if before == after {
        return Ok(());
    }
    match &after {
        Some(a) => jobs.insert(job.to_string(), a.clone()),
        None => jobs.remove(job),
    };
    if jobs.is_empty() {
        saved.remove(project);
    }
    write_json(&path, &saved)?;
    append(
        dir,
        &Logged {
            project: project.to_string(),
            job: job.to_string(),
            change: Change {
                at: crate::chat::now_ms(),
                by: by.to_string(),
                before,
                after,
                undo,
            },
            record: None,
        },
    )
}

/// `job` made fit to keep: names trimmed, new rules given ids and the version raised when the
/// rules changed. Refused when it breaks a rule of what a job can hold.
fn checked(mut job: Job, before: Option<&Job>, others: &[&Job]) -> Result<Job> {
    let bad = |why: &str| Err(BridgeError::Invalid(why.to_string()));
    let name = |n: &str| n.trim().to_string();
    job.lead = job.lead.as_deref().map(name).filter(|n| !n.is_empty());
    job.workers = job
        .workers
        .iter()
        .map(|n| name(n))
        .filter(|n| !n.is_empty())
        .collect();
    let mut people: Vec<&str> = job.lead.iter().map(String::as_str).collect();
    people.extend(job.workers.iter().map(String::as_str));
    if people.len() > MAX_PEOPLE {
        return bad("A job can have at most 50 agents");
    }
    for (i, p) in people.iter().enumerate() {
        if p.chars().count() > MAX_NAME {
            return bad("An agent's name is at most 64 characters");
        }
        if p.eq_ignore_ascii_case("sous") {
            return bad("The Concierge can't lead or work in a job");
        }
        if people[..i].iter().any(|q| q.eq_ignore_ascii_case(p)) {
            return bad(&format!("{p} is in this job twice"));
        }
        let elsewhere = others.iter().any(|o| {
            o.lead
                .iter()
                .chain(o.workers.iter())
                .any(|q| q.eq_ignore_ascii_case(p))
        });
        if elsewhere {
            return bad(&format!("{p} is already in another job"));
        }
    }
    if job.rules.len() > MAX_RULES {
        return bad("A job can have at most 20 rules");
    }
    let mut next = before
        .into_iter()
        .chain(others.iter().copied())
        .flat_map(|j| j.rules.iter())
        .chain(job.rules.iter())
        .filter_map(|r| r.id.strip_prefix('r')?.parse::<u32>().ok())
        .max()
        .unwrap_or(0);
    // Ids are Yoke's own: `r` and a number. A window sends back only ids it was given.
    let is_id = |id: &str| {
        id.strip_prefix('r')
            .is_some_and(|n| (1..=6).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
    };
    if job.rules.iter().any(|r| !r.id.is_empty() && !is_id(&r.id)) {
        return bad("A rule's id is r and a number");
    }
    let mut ids: Vec<String> = Vec::new();
    for rule in &mut job.rules {
        rule.text = rule.text.trim().to_string();
        if rule.text.is_empty() || rule.text.chars().count() > MAX_TEXT {
            return bad("Each rule needs words, at most 400 characters");
        }
        if let Some(c) = &mut rule.check {
            c.label = c.label.trim().to_string();
            c.fallback = c.fallback.trim().to_string();
            c.allowed = c
                .allowed
                .iter()
                .map(|a| name(a))
                .filter(|a| !a.is_empty())
                .collect();
            let label_ok = !c.label.is_empty()
                && c.label.len() <= MAX_LABEL
                && c.label
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.'));
            if !label_ok {
                return bad("A rule's label is one bd label: letters, digits, - _ : or .");
            }
            let too_long = c.allowed.iter().any(|a| a.chars().count() > MAX_NAME);
            if c.allowed.is_empty() || c.allowed.len() > MAX_PEOPLE || too_long {
                return bad("A checked rule names who may do the work, each at most 64 characters");
            }
            if c.fallback.is_empty() || c.fallback.chars().count() > MAX_TEXT {
                return bad("A checked rule says what happens otherwise, at most 400 characters");
            }
        } else if rule.blocking {
            return bad("Only a rule with a check can stop work");
        }
        if rule.id.is_empty() {
            next += 1;
            rule.id = format!("r{next}");
        }
        if ids.contains(&rule.id) {
            return bad("Two rules have the same id");
        }
        ids.push(rule.id.clone());
    }
    let old = before.map(|b| b.version).unwrap_or(0);
    let same_rules =
        before.is_some_and(|b| b.rules == job.rules) || (before.is_none() && job.rules.is_empty());
    job.version = if same_rules { old } else { old + 1 };
    Ok(job)
}

/// Every change of `job` in `project`, oldest first. A line that doesn't read as one (a torn
/// write) is skipped.
pub fn history(dir: &Path, project: &str, job: &str) -> Result<Vec<Change>> {
    Ok(lines(dir)?
        .into_iter()
        .filter(|l| l.project == project && l.job == job && l.record.is_none())
        .map(|l| l.change)
        .collect())
}

/// Every line of the log that reads as one; a torn write is skipped.
fn lines(dir: &Path) -> Result<Vec<Logged>> {
    let text = match std::fs::read_to_string(dir.join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    Ok(text
        .lines()
        .filter_map(|l| serde_json::from_str::<Logged>(l).ok())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy_rule(blocking: bool) -> Rule {
        Rule {
            id: String::new(),
            text: "Only the Copywriter writes marketing copy. If there isn't one, hold the draft and ask the lead.".into(),
            check: Some(Check {
                label: "copy".into(),
                allowed: vec!["copywriter".into()],
                fallback: "Assign campaign copy to a copywriter".into(),
            }),
            blocking,
        }
    }

    fn marketing() -> Job {
        Job {
            on: true,
            lead: Some("vale".into()),
            workers: vec!["reed".into(), "fern".into()],
            rules: vec![copy_rule(true)],
            version: 0,
        }
    }

    #[test]
    fn a_save_raises_the_version_logs_it_and_undo_puts_it_back() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let v = set(d, "p", "marketing", marketing(), "DROdio", 0).unwrap();
        let m = &v.jobs["marketing"];
        assert_eq!((m.version, m.rules[0].id.as_str()), (1, "r1"));
        assert_eq!(v.changes["marketing"], 1);

        // A change of workers only keeps the rules' version.
        let mut fewer = m.clone();
        fewer.workers.pop();
        let v = set(d, "p", "marketing", fewer, "Mary", 1).unwrap();
        assert_eq!(v.jobs["marketing"].version, 1);

        let mut reworded = v.jobs["marketing"].clone();
        reworded.rules[0].text = "Only the Copywriter writes copy.".into();
        let v = set(d, "p", "marketing", reworded, "DROdio", 2).unwrap();
        assert_eq!(
            (v.jobs["marketing"].version, v.changes["marketing"]),
            (2, 3)
        );

        let log = history(d, "p", "marketing").unwrap();
        assert_eq!(log.len(), 3);
        assert_eq!(log[1].by, "Mary");
        assert_eq!(
            log[2].before.as_ref().unwrap().rules[0].text,
            copy_rule(true).text
        );

        // Undo brings the old words back, under a new version: what applied stays told apart.
        let v = undo(d, "p", "marketing", "DROdio", 3).unwrap();
        let m = &v.jobs["marketing"];
        assert_eq!(m.rules[0].text, copy_rule(true).text);
        assert_eq!((m.version, v.changes["marketing"]), (3, 4));
        assert!(history(d, "p", "marketing").unwrap()[3].undo);
    }

    #[test]
    fn a_room_keeps_sending_the_change_count_once_every_job_is_undone() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        assert_eq!(shared(d, "p").unwrap(), None);
        set(d, "p", "marketing", marketing(), "DROdio", 0).unwrap();
        undo(d, "p", "marketing", "DROdio", 1).unwrap();
        let sent = shared(d, "p").unwrap().expect("sent though no job is left");
        assert!(sent.jobs.is_empty());
        // So an Owner's window expects the count the host has, and its save goes through.
        let expect = sent.changes["marketing"];
        assert!(set(d, "p", "marketing", marketing(), "Sam", expect).is_ok());
    }

    #[test]
    fn a_save_from_a_stale_view_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        set(d, "p", "marketing", marketing(), "DROdio", 0).unwrap();
        let e = set(d, "p", "marketing", Job::default(), "Mary", 0).unwrap_err();
        assert!(e.to_string().contains(CHANGED_SINCE), "{e}");
        let e = undo(d, "p", "marketing", "Mary", 0).unwrap_err();
        assert!(e.to_string().contains(CHANGED_SINCE), "{e}");
        assert_eq!(history(d, "p", "marketing").unwrap().len(), 1);
        assert!(view(d, "p").unwrap().jobs["marketing"].on);
    }

    #[test]
    fn an_unreadable_file_is_reported_and_kept_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        std::fs::write(d.join(FILE), "{ not json").unwrap();
        let e = view(d, "p").unwrap_err();
        assert!(e.to_string().contains(UNREADABLE), "{e}");
        assert!(set(d, "p", "marketing", marketing(), "DROdio", 0).is_err());
        assert_eq!(std::fs::read_to_string(d.join(FILE)).unwrap(), "{ not json");

        start_over(d).unwrap();
        assert!(view(d, "p").unwrap().jobs.is_empty());
        let kept: Vec<_> = std::fs::read_dir(d)
            .unwrap()
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.starts_with("jobs.json.unreadable-"))
            .collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(
            std::fs::read_to_string(d.join(&kept[0])).unwrap(),
            "{ not json"
        );
    }

    #[test]
    fn what_a_job_can_hold() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let refused = |job: Job| {
            set(d, "p", "marketing", job, "DROdio", 0)
                .unwrap_err()
                .to_string()
        };

        let mut j = marketing();
        j.rules[0].check = None;
        assert!(refused(j).contains("Only a rule with a check can stop work"));

        let mut j = marketing();
        j.lead = Some("sous".into());
        assert!(refused(j).contains("Concierge"));

        let mut j = marketing();
        j.workers.push("Vale".into());
        assert!(refused(j).contains("twice"));

        let mut j = marketing();
        j.rules[0].check.as_mut().unwrap().label = "two words".into();
        assert!(refused(j).contains("label"));

        let mut j = marketing();
        j.rules[0].check.as_mut().unwrap().allowed = vec![" ".into()];
        assert!(refused(j).contains("who may"));

        let mut j = marketing();
        j.rules[0].id = "r4294967295".into();
        assert!(refused(j).contains("id"));

        let mut j = marketing();
        j.workers.push("x".repeat(65));
        assert!(refused(j).contains("64 characters"));

        assert!(set(d, "p", "design", marketing(), "DROdio", 0).is_err());

        // An agent is in one job at most.
        set(d, "p", "marketing", marketing(), "DROdio", 0).unwrap();
        let eng = Job {
            on: true,
            lead: Some("fern".into()),
            ..Job::default()
        };
        assert!(set(d, "p", "engineering", eng, "DROdio", 0)
            .unwrap_err()
            .to_string()
            .contains("another job"));
        // Each project keeps its own.
        assert!(view(d, "q").unwrap().jobs.is_empty());
    }
}
