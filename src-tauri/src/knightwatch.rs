//! Knightwatch reviews per project: the person's choice of mode, kept in Yoke's own data
//! folder (never in the reviewed repository), and which PR heads still need a local review.
use crate::store::write_json;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::{fs, io, path::Path};

const FILE: &str = "knightwatch.json";
/// Two quick changes must not both read the old file and lose one of the writes.
static WRITE: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    /// Every new head of an open PR is reviewed.
    #[default]
    Automatic,
    /// Reviewed only when the person asks.
    OnRequest,
    /// Nothing is dispatched or retried.
    Off,
}

/// Mode by project id; a project that isn't listed uses the default.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Settings {
    #[serde(default)]
    pub modes: BTreeMap<String, Mode>,
}

impl Settings {
    pub fn mode(&self, project: &str) -> Mode {
        self.modes.get(project).copied().unwrap_or_default()
    }
}

pub fn load(dir: &Path) -> io::Result<Settings> {
    match fs::read(dir.join(FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Settings::default()),
        Err(e) => Err(e),
    }
}

/// An unreadable file is an error, not Automatic: a saved Off must never turn back on.
pub fn set_mode(dir: &Path, project: &str, mode: Mode) -> io::Result<Settings> {
    let _guard = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut settings = load(dir)?;
    settings.modes.insert(project.into(), mode);
    write_json(&dir.join(FILE), &settings)?;
    Ok(settings)
}

/// Drop the modes of projects that no longer exist, so a new project that reuses an id starts
/// from the default. An unreadable file is left alone, like `set_mode` leaves it.
pub fn forget_removed(dir: &Path, projects: &[&str]) -> io::Result<()> {
    let _guard = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut settings = load(dir)?;
    let before = settings.modes.len();
    settings
        .modes
        .retain(|id, _| projects.contains(&id.as_str()));
    if settings.modes.len() != before {
        write_json(&dir.join(FILE), &settings)?;
    }
    Ok(())
}

/// One open PR as `gh pr list --json` with `PR_FIELDS` reports it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenPr {
    pub number: u64,
    #[serde(default)]
    pub title: String,
    pub head_ref_oid: String,
    pub base_ref_oid: String,
    /// Whether it comes from a fork; None when GitHub's answer didn't say.
    pub is_cross_repository: Option<bool>,
}

pub const PR_FIELDS: &str = "number,title,headRefOid,baseRefOid,isCrossRepository";

impl OpenPr {
    /// Why this PR is never reviewed here, if it isn't. The CLI has no sandbox and its agents
    /// use the person's own sign-ins, so only a branch of the project's own repository, which
    /// takes write access to push, is reviewed.
    pub fn refusal(&self) -> Option<&'static str> {
        match self.is_cross_repository {
            Some(false) => None,
            Some(true) => Some("This pull request comes from a fork, so Knightwatch doesn't review it on this Mac."),
            None => Some("GitHub didn't say whether this pull request comes from a fork, so Knightwatch doesn't review it on this Mac."),
        }
    }
}

/// What makes two reviews the same review; a new head or base is a new job.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct Job {
    pub repo: String,
    pub pr: u64,
    pub head: String,
    pub base: String,
    /// Reviews stay local (`--no-post`) until a posting account is set up.
    pub post: bool,
}

impl Job {
    pub fn args(&self) -> Vec<String> {
        let mut args = vec![
            "review".into(),
            "pr".into(),
            format!("https://github.com/{}/pull/{}", self.repo, self.pr),
        ];
        if !self.post {
            args.push("--no-post".into());
        }
        args
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Pending,
    Running,
    Done,
    Failed,
}

/// Jobs this Mac has seen, so a head is reviewed once.
pub type Queue = BTreeMap<Job, State>;

/// Queue each open PR head not seen before, except a refused PR's. Automatic mode only: On
/// request waits for the person and Off dispatches nothing.
pub fn plan(mode: Mode, repo: &str, open: &[OpenPr], post: bool, queue: &mut Queue) {
    if mode != Mode::Automatic {
        return;
    }
    for pr in open.iter().filter(|pr| pr.refusal().is_none()) {
        let job = Job {
            repo: repo.into(),
            pr: pr.number,
            head: pr.head_ref_oid.clone(),
            base: pr.base_ref_oid.clone(),
            post,
        };
        queue.entry(job).or_insert(State::Pending);
    }
}

/// The next job to start, or none while one is running: reviews run one at a time.
/// Only Automatic starts queued jobs; leaving it stops them waiting.
pub fn next(mode: Mode, queue: &Queue) -> Option<Job> {
    if mode != Mode::Automatic || queue.values().any(|s| *s == State::Running) {
        return None;
    }
    queue
        .iter()
        .find(|(_, s)| **s == State::Pending)
        .map(|(j, _)| j.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(number: u64, head: &str) -> OpenPr {
        OpenPr {
            number,
            title: String::new(),
            head_ref_oid: head.into(),
            base_ref_oid: "base1".into(),
            is_cross_repository: Some(false),
        }
    }

    #[test]
    fn a_head_is_queued_once_and_a_new_head_is_a_new_job() {
        let mut q = Queue::new();
        plan(Mode::Automatic, "o/r", &[pr(7, "a")], false, &mut q);
        let first = next(Mode::Automatic, &q).unwrap();
        q.insert(first.clone(), State::Done);
        plan(Mode::Automatic, "o/r", &[pr(7, "a")], false, &mut q);
        assert_eq!(next(Mode::Automatic, &q), None);
        plan(Mode::Automatic, "o/r", &[pr(7, "b")], false, &mut q);
        assert_eq!(next(Mode::Automatic, &q).unwrap().head, "b");
        assert_eq!(
            first.args(),
            ["review", "pr", "https://github.com/o/r/pull/7", "--no-post"]
        );
    }

    #[test]
    fn off_and_on_request_never_dispatch_on_their_own() {
        let mut q = Queue::new();
        plan(Mode::OnRequest, "o/r", &[pr(1, "a")], false, &mut q);
        plan(Mode::Off, "o/r", &[pr(1, "a")], false, &mut q);
        assert!(q.is_empty());
        plan(Mode::Automatic, "o/r", &[pr(1, "a")], false, &mut q);
        assert_eq!(next(Mode::Off, &q), None);
        assert_eq!(next(Mode::OnRequest, &q), None);
    }

    #[test]
    fn a_fork_or_a_pr_of_unknown_origin_is_never_queued() {
        let mut q = Queue::new();
        let from = |number, is_cross_repository| OpenPr {
            is_cross_repository,
            ..pr(number, "a")
        };
        let open = [from(1, Some(true)), from(2, None), from(3, Some(false))];
        plan(Mode::Automatic, "o/r", &open, false, &mut q);
        assert_eq!(q.keys().map(|j| j.pr).collect::<Vec<_>>(), [3]);
    }

    #[test]
    fn one_review_runs_at_a_time() {
        let mut q = Queue::new();
        plan(
            Mode::Automatic,
            "o/r",
            &[pr(1, "a"), pr(2, "b")],
            false,
            &mut q,
        );
        let j = next(Mode::Automatic, &q).unwrap();
        q.insert(j, State::Running);
        assert_eq!(next(Mode::Automatic, &q), None);
    }

    #[test]
    fn changes_made_at_once_are_all_kept() {
        let dir = tempfile::tempdir().unwrap();
        std::thread::scope(|scope| {
            for i in 0..16 {
                let dir = dir.path();
                scope.spawn(move || set_mode(dir, &format!("p{i}"), Mode::Off).unwrap());
            }
        });
        assert_eq!(load(dir.path()).unwrap().modes.len(), 16);
    }

    #[test]
    fn a_removed_projects_mode_is_dropped_and_the_rest_kept() {
        let dir = tempfile::tempdir().unwrap();
        set_mode(dir.path(), "kept", Mode::Off).unwrap();
        set_mode(dir.path(), "gone", Mode::OnRequest).unwrap();
        forget_removed(dir.path(), &["kept", "new"]).unwrap();
        let modes = load(dir.path()).unwrap().modes;
        assert_eq!(modes, BTreeMap::from([("kept".to_string(), Mode::Off)]));
        fs::write(dir.path().join(FILE), "{").unwrap();
        assert!(forget_removed(dir.path(), &[]).is_err());
        assert_eq!(fs::read_to_string(dir.path().join(FILE)).unwrap(), "{");
    }

    #[test]
    fn off_is_saved_and_an_unreadable_file_never_reverts_to_automatic() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()).unwrap().mode("p"), Mode::Automatic);
        set_mode(dir.path(), "p", Mode::Off).unwrap();
        assert_eq!(load(dir.path()).unwrap().mode("p"), Mode::Off);
        fs::write(dir.path().join(FILE), "{").unwrap();
        assert!(set_mode(dir.path(), "q", Mode::Automatic).is_err());
        assert!(load(dir.path()).is_err());
    }
}
