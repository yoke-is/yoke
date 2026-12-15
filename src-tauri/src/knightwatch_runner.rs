//! Reviews new PR heads on their own for projects set to Automatic: about once a minute it
//! reads each such repository's open PRs, queues every head it hasn't seen, and runs the
//! oldest queued review, one at a time, with the local Knightwatch CLI (`--no-post` until a
//! posting account is set up). The queue is kept in `knightwatch-queue.json` so a head is
//! reviewed once across restarts; a review that was running when Yoke quit runs again.
//! Global Stop starts nothing and ends the review in flight, as quitting Yoke does.
//! Known limit: the CLI's `review pr` takes no commit, so it reviews the PR's head when it
//! starts; a head that moved after it was queued is reviewed at the newer commit, which is
//! then queued too.
use crate::knightwatch::{self, Job, OpenPr, State};
use crate::store::write_json;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const EVERY: Duration = Duration::from_secs(60);
/// How long a cancelled review has to stop before it is killed.
const GRACE: Duration = Duration::from_secs(3);
const FILE: &str = "knightwatch-queue.json";

/// One queued review. Kept as a list, oldest first: JSON can't key a map by a `Job`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    pub job: Job,
    pub state: State,
}

/// The saved queue. A review left Running by a quit runs again; an unreadable file starts
/// empty, which at worst reviews a head twice.
pub fn load(dir: &Path) -> Vec<Entry> {
    let mut entries: Vec<Entry> = match crate::store::read_json(&dir.join(FILE)) {
        Ok(entries) => entries.unwrap_or_default(),
        Err(e) => {
            crate::applog::write(&format!(
                "Knightwatch: the review queue was unreadable: {e}"
            ));
            Vec::new()
        }
    };
    for e in &mut entries {
        if e.state == State::Running {
            e.state = State::Pending;
        }
    }
    entries
}

/// A project as the runner needs it: its id, and its GitHub repository if it has one.
pub struct Project {
    pub id: String,
    pub repo: Option<String>,
}

/// A review started in the background.
pub trait Review: Send {
    /// `Some(succeeded)` once it has ended.
    fn finished(&mut self) -> Option<bool>;
    /// End it and anything it started.
    fn cancel(&mut self);
}

/// Everything outside the queue, so tests can stand in for it.
pub trait World {
    /// Stopped, or not the host: nothing new starts.
    fn paused(&self) -> bool;
    /// Every project, or an error when the list couldn't be read.
    fn projects(&self) -> Result<Vec<Project>, String>;
    fn open_prs(&self, repo: &str) -> Result<Vec<OpenPr>, String>;
    /// Whether the CLI is installed: until it is, no PRs are read.
    fn installed(&self) -> bool;
    /// Whether the CLI is installed and everything it needs is signed in.
    fn ready(&self) -> bool;
    fn start(&self, job: &Job) -> Result<Box<dyn Review>, String>;
}

#[derive(Default)]
struct Inner {
    entries: Option<Vec<Entry>>,
    running: Option<Box<dyn Review>>,
    /// A cancelled review is still being ended: nothing starts beside it.
    ending: bool,
}

pub struct Runner {
    dir: PathBuf,
    inner: Mutex<Inner>,
    /// Yoke is quitting: nothing starts again.
    quitting: std::sync::atomic::AtomicBool,
}

impl Runner {
    pub fn new(dir: &Path) -> Runner {
        Runner {
            dir: dir.to_path_buf(),
            inner: Mutex::default(),
            quitting: Default::default(),
        }
    }

    /// Yoke is quitting: end the review in flight and start nothing more. It runs again at the
    /// next launch.
    pub fn quit(&self) {
        self.quitting
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.cancel();
        // A Stop may be ending a review on another thread: let it finish before Yoke exits.
        let deadline = std::time::Instant::now() + GRACE + Duration::from_secs(1);
        while self.inner.lock().unwrap_or_else(|e| e.into_inner()).ending
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn save(&self, entries: &[Entry]) {
        if let Err(e) = write_json(&self.dir.join(FILE), &entries) {
            crate::applog::write(&format!("Knightwatch: couldn't save the review queue: {e}"));
        }
    }

    /// One pass: note a finished review, queue new heads, forget closed ones, start the next.
    /// The slow reads (git, `gh` and the setup check) happen without the lock, so a Stop that
    /// lands mid-pass never waits behind them; the lock is held only to update the queue and
    /// start. Stop sets its flag before it halts, so a start checked under the lock can't slip
    /// past it.
    pub fn tick(&self, world: &dyn World) {
        let read = self.read(world);
        let next = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let inner = &mut *inner;
            let entries = inner.entries.get_or_insert_with(|| load(&self.dir));
            let before = entries.clone();
            if let Some(ended) = inner.running.as_mut().and_then(|r| r.finished()) {
                inner.running = None;
                let state = if ended { State::Done } else { State::Failed };
                for e in entries.iter_mut().filter(|e| e.state == State::Running) {
                    e.state = state;
                }
            }
            let automatic = match read {
                Ok(open) => merge(entries, open),
                Err(e) => {
                    crate::applog::write(&format!("Knightwatch: no reviews started: {e}"));
                    BTreeSet::new()
                }
            };
            if *entries != before {
                self.save(entries);
            }
            let idle = inner.running.is_none() && !world.paused();
            idle.then(|| {
                entries
                    .iter()
                    .find(|e| e.state == State::Pending && automatic.contains(&e.job.repo))
                    .map(|e| e.job.clone())
            })
            .flatten()
        };
        let Some(job) = next else { return };
        if !world.ready() {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let inner = &mut *inner;
        let quitting = self.quitting.load(std::sync::atomic::Ordering::SeqCst);
        if inner.running.is_some() || inner.ending || quitting || world.paused() {
            return;
        }
        let entries = inner.entries.get_or_insert_with(|| load(&self.dir));
        let Some(i) = entries
            .iter()
            .position(|e| e.job == job && e.state == State::Pending)
        else {
            return;
        };
        match world.start(&job) {
            Ok(review) => {
                crate::applog::write(&format!(
                    "Knightwatch: reviewing {} #{} at {} (Automatic)",
                    job.repo, job.pr, job.head
                ));
                inner.running = Some(review);
                entries[i].state = State::Running;
            }
            Err(e) => {
                crate::applog::write(&format!(
                    "Knightwatch: couldn't start a review of {} #{}: {e}",
                    job.repo, job.pr
                ));
                entries[i].state = State::Failed;
            }
        }
        self.save(entries);
    }

    /// The open PRs of each Automatic repository whose list could be read. Nothing is read
    /// until the CLI is installed. A mode file that can't be read starts no reviews.
    fn read(&self, world: &dyn World) -> Result<Vec<(String, Vec<OpenPr>)>, String> {
        if !world.installed() {
            return Ok(Vec::new());
        }
        let projects = world.projects()?;
        let ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
        if let Err(e) = knightwatch::forget_removed(&self.dir, &ids) {
            return Err(format!("Knightwatch settings are unreadable: {e}"));
        }
        let settings = knightwatch::load(&self.dir).map_err(|e| e.to_string())?;
        // A repository two projects share is reviewed once, if either is Automatic.
        let repos: BTreeSet<String> = projects
            .iter()
            .filter(|p| settings.mode(&p.id) == knightwatch::Mode::Automatic)
            .filter_map(|p| p.repo.clone())
            .collect();
        Ok(repos
            .into_iter()
            .filter_map(|repo| {
                let mut open = world.open_prs(&repo).ok()?;
                open.sort_by_key(|pr| pr.number);
                Some((repo, open))
            })
            .collect())
    }

    /// End the review in flight; it is queued again for after Resume. The queue is updated
    /// under the lock and the review is ended after it is released.
    fn cancel(&self) {
        let mut review = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(review) = inner.running.take() else {
                return;
            };
            if let Some(entries) = inner.entries.as_mut() {
                for e in entries.iter_mut().filter(|e| e.state == State::Running) {
                    e.state = State::Pending;
                }
                let entries = entries.clone();
                self.save(&entries);
            }
            inner.ending = true;
            review
        };
        review.cancel();
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).ending = false;
    }
}

/// Queue each read repository's new heads and drop the heads that are no longer open; the
/// repositories that may start reviews.
fn merge(entries: &mut Vec<Entry>, read: Vec<(String, Vec<OpenPr>)>) -> BTreeSet<String> {
    let mut ready = BTreeSet::new();
    for (repo, open) in read {
        let mut queue: knightwatch::Queue =
            entries.iter().map(|e| (e.job.clone(), e.state)).collect();
        knightwatch::plan(
            knightwatch::Mode::Automatic,
            &repo,
            &open,
            false,
            &mut queue,
        );
        for pr in &open {
            let job = Job {
                repo: repo.clone(),
                pr: pr.number,
                head: pr.head_ref_oid.clone(),
                base: pr.base_ref_oid.clone(),
                post: false,
            };
            if queue.contains_key(&job) && !entries.iter().any(|e| e.job == job) {
                entries.push(Entry {
                    job,
                    state: State::Pending,
                });
            }
        }
        // A head no longer open won't be reviewed; one under review finishes first.
        entries.retain(|e| {
            e.job.repo != repo
                || e.state == State::Running
                || open.iter().any(|pr| {
                    pr.number == e.job.pr
                        && pr.head_ref_oid == e.job.head
                        && pr.base_ref_oid == e.job.base
                })
        });
        ready.insert(repo);
    }
    ready
}

impl crate::stop::Halt for Runner {
    fn halt(&self) {
        self.cancel();
    }
    fn settle(&self) {}
    fn resume(&self) {}
}

/// A review run by the CLI in the person's login shell, leading its own process group so a
/// cancel ends what it started on this Mac too.
struct Cli(std::process::Child);

impl Review for Cli {
    fn finished(&mut self) -> Option<bool> {
        match self.0.try_wait() {
            Ok(Some(status)) => Some(status.success()),
            Ok(None) => None,
            Err(_) => Some(false),
        }
    }

    /// SIGTERM lets the CLI stop its review; whatever of its group is left after it ends, or
    /// after `GRACE`, is killed.
    fn cancel(&mut self) {
        let group = self.0.id() as libc::pid_t;
        let running = |c: &mut std::process::Child| matches!(c.try_wait(), Ok(None));
        if running(&mut self.0) {
            // SAFETY: the child is not yet reaped, so its id still names its own process group.
            unsafe { libc::killpg(group, libc::SIGTERM) };
            // The whole group gets the grace: signal 0 only asks whether any member is left.
            let deadline = std::time::Instant::now() + GRACE;
            // SAFETY: as above, and a group id isn't reused while a member is left.
            let left =
                |c: &mut std::process::Child| running(c) || unsafe { libc::killpg(group, 0) } == 0;
            while left(&mut self.0) && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            // SAFETY: as above. Once the group is empty its id could in principle be reused,
            // so the kill is sent only while members are left.
            if unsafe { libc::killpg(group, 0) } == 0 {
                unsafe { libc::killpg(group, libc::SIGKILL) };
            }
        }
        let _ = self.0.wait();
    }
}

/// Run `cmd` in the person's login shell, so it finds the tools their Terminal does.
fn login_shell(cmd: &str) -> std::process::Command {
    use std::os::unix::process::CommandExt;
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut c = std::process::Command::new(shell);
    c.arg("-lc")
        .arg(cmd)
        .current_dir("/")
        .stdin(std::process::Stdio::null())
        .process_group(0);
    c
}

/// This Mac: local projects only, since the CLI and the reviews it saves live here.
pub struct Live<'a> {
    pub bridge: &'a crate::bridge::KitchenBridge,
    pub paused: &'a dyn Fn() -> bool,
}

impl World for Live<'_> {
    fn paused(&self) -> bool {
        (self.paused)()
    }

    fn projects(&self) -> Result<Vec<Project>, String> {
        let store = self.bridge.store();
        let all = store
            .load_projects()
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        Ok(all
            .into_iter()
            .map(|p| {
                let repo = p.is_local().then(|| origin(&p.folder)).flatten();
                Project { id: p.id, repo }
            })
            .collect())
    }

    fn open_prs(&self, repo: &str) -> Result<Vec<OpenPr>, String> {
        let cmd = format!(
            "gh pr list -R {} --state open --limit 100 --json number,headRefOid,baseRefOid",
            crate::quote::sh_quote(repo)
        );
        let out = login_shell(&cmd)
            .stderr(std::process::Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!("gh pr list failed for {repo}"));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        // A login shell's profile may print first; the list is the last line.
        let list = text.lines().rev().find(|l| l.trim_start().starts_with('['));
        serde_json::from_str(list.unwrap_or("")).map_err(|e| e.to_string())
    }

    fn installed(&self) -> bool {
        crate::knightwatch_setup::tool_path(self.bridge.store().dir()).is_file()
    }

    fn ready(&self) -> bool {
        crate::knightwatch_setup::check_this_mac(self.bridge.store().dir()).is_ok_and(|s| s.ready)
    }

    fn start(&self, job: &Job) -> Result<Box<dyn Review>, String> {
        let tool = crate::knightwatch_setup::tool_path(self.bridge.store().dir());
        let mut words = vec![crate::quote::sh_quote(&tool.to_string_lossy())];
        words.extend(job.args().iter().map(|a| crate::quote::sh_quote(a)));
        let child = login_shell(&format!("exec {}", words.join(" ")))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(Box::new(Cli(child)))
    }
}

/// The GitHub repository a local project's `origin` names, if any.
fn origin(folder: &str) -> Option<String> {
    let out = std::process::Command::new("git")
        .args(["-C", folder, "remote", "get-url", "origin"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| crate::deploy::github_repo(&String::from_utf8_lossy(&out.stdout)))
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knightwatch::Mode;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    #[derive(Default)]
    struct Flags {
        ended: Mutex<Option<bool>>,
        cancelled: AtomicBool,
        /// When set, `cancel` waits for it, as a review slow to end does.
        slow: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }

    struct Fake(Arc<Flags>);
    impl Review for Fake {
        fn finished(&mut self) -> Option<bool> {
            *self.0.ended.lock().unwrap()
        }
        fn cancel(&mut self) {
            self.0.cancelled.store(true, Ordering::SeqCst);
            let slow = self.0.slow.lock().unwrap().take();
            if let Some(slow) = slow {
                let _ = slow.recv();
            }
        }
    }

    #[derive(Default)]
    struct Mac {
        paused: AtomicBool,
        unready: AtomicBool,
        projects: Mutex<Vec<(String, Option<String>)>>,
        open: Mutex<Vec<OpenPr>>,
        started: Mutex<Vec<Job>>,
        lists: AtomicUsize,
        review: Mutex<Arc<Flags>>,
        uninstalled: AtomicBool,
        /// Told when `open_prs` is entered; `open_prs` then waits for `hold` to be sent.
        entered: Mutex<Option<std::sync::mpsc::Sender<()>>>,
        hold: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }

    impl World for Mac {
        fn paused(&self) -> bool {
            self.paused.load(Ordering::SeqCst)
        }
        fn projects(&self) -> Result<Vec<Project>, String> {
            Ok(self
                .projects
                .lock()
                .unwrap()
                .iter()
                .map(|(id, repo)| Project {
                    id: id.clone(),
                    repo: repo.clone(),
                })
                .collect())
        }
        fn open_prs(&self, _: &str) -> Result<Vec<OpenPr>, String> {
            self.lists.fetch_add(1, Ordering::SeqCst);
            if let Some(entered) = self.entered.lock().unwrap().take() {
                entered.send(()).unwrap();
            }
            let hold = self.hold.lock().unwrap().take();
            if let Some(hold) = hold {
                let _ = hold.recv();
            }
            Ok(self.open.lock().unwrap().clone())
        }
        fn installed(&self) -> bool {
            !self.uninstalled.load(Ordering::SeqCst)
        }
        fn ready(&self) -> bool {
            !self.unready.load(Ordering::SeqCst)
        }
        fn start(&self, job: &Job) -> Result<Box<dyn Review>, String> {
            self.started.lock().unwrap().push(job.clone());
            let flags = Arc::new(Flags::default());
            *self.review.lock().unwrap() = Arc::clone(&flags);
            Ok(Box::new(Fake(flags)))
        }
    }

    fn pr(number: u64, head: &str) -> OpenPr {
        OpenPr {
            number,
            head_ref_oid: head.into(),
            base_ref_oid: "base".into(),
        }
    }

    fn mac(open: Vec<OpenPr>) -> Mac {
        let m = Mac::default();
        *m.projects.lock().unwrap() = vec![("p".into(), Some("o/r".into()))];
        *m.open.lock().unwrap() = open;
        m
    }

    fn heads(m: &Mac) -> Vec<String> {
        m.started
            .lock()
            .unwrap()
            .iter()
            .map(|j| format!("#{} {}", j.pr, j.head))
            .collect()
    }

    fn finish(m: &Mac, ok: bool) {
        *m.review.lock().unwrap().ended.lock().unwrap() = Some(ok);
    }

    #[test]
    fn reviews_each_new_head_once_one_at_a_time_oldest_pr_first() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(9, "b"), pr(3, "a")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        r.tick(&m);
        assert_eq!(heads(&m), ["#3 a"], "one review at a time");
        assert!(m.started.lock().unwrap()[0]
            .args()
            .contains(&"--no-post".to_string()));
        finish(&m, true);
        r.tick(&m);
        assert_eq!(heads(&m), ["#3 a", "#9 b"]);
        finish(&m, false);
        r.tick(&m);
        r.tick(&m);
        assert_eq!(
            heads(&m),
            ["#3 a", "#9 b"],
            "a failed review is not retried"
        );
        *m.open.lock().unwrap() = vec![pr(3, "a2"), pr(9, "b")];
        r.tick(&m);
        assert_eq!(
            heads(&m),
            ["#3 a", "#9 b", "#3 a2"],
            "a new head is a new review"
        );
    }

    #[test]
    fn the_queue_survives_a_restart_and_a_review_cut_off_by_a_quit_runs_again() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a"), pr(2, "b")]);
        Runner::new(dir.path()).tick(&m);
        assert_eq!(heads(&m), ["#1 a"]);
        let saved = load(dir.path());
        assert_eq!(saved.len(), 2);
        assert!(saved.iter().all(|e| e.state == State::Pending));
        let again = Runner::new(dir.path());
        again.tick(&m);
        assert_eq!(heads(&m), ["#1 a", "#1 a"]);
        finish(&m, true);
        again.tick(&m);
        assert_eq!(heads(&m), ["#1 a", "#1 a", "#2 b"]);
        finish(&m, true);
        again.tick(&m);
        Runner::new(dir.path()).tick(&m);
        assert_eq!(
            heads(&m),
            ["#1 a", "#1 a", "#2 b"],
            "done heads stay done after a restart"
        );
    }

    #[test]
    fn closed_heads_are_forgotten_but_a_running_review_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a"), pr(2, "b")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        m.open.lock().unwrap().clear();
        r.tick(&m);
        let left: Vec<_> = load(dir.path()).into_iter().map(|e| e.job.pr).collect();
        assert_eq!(
            left,
            [1],
            "the closed, unstarted #2 is dropped; #1 is still running"
        );
        finish(&m, true);
        r.tick(&m);
        r.tick(&m);
        assert!(load(dir.path()).is_empty());
        assert_eq!(heads(&m), ["#1 a"]);
    }

    #[test]
    fn only_automatic_projects_with_a_repo_start_reviews() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        *m.projects.lock().unwrap() =
            vec![("off".into(), Some("o/r".into())), ("folder".into(), None)];
        knightwatch::set_mode(dir.path(), "off", Mode::Off).unwrap();
        let r = Runner::new(dir.path());
        r.tick(&m);
        knightwatch::set_mode(dir.path(), "off", Mode::OnRequest).unwrap();
        r.tick(&m);
        assert!(heads(&m).is_empty());
        assert_eq!(m.lists.load(Ordering::SeqCst), 0, "no repo was even read");
        knightwatch::set_mode(dir.path(), "off", Mode::Automatic).unwrap();
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a"]);
    }

    #[test]
    fn an_unreadable_mode_file_starts_nothing() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("knightwatch.json"), "{").unwrap();
        let m = mac(vec![pr(1, "a")]);
        Runner::new(dir.path()).tick(&m);
        assert!(heads(&m).is_empty());
    }

    #[test]
    fn a_removed_projects_mode_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        knightwatch::set_mode(dir.path(), "gone", Mode::Off).unwrap();
        knightwatch::set_mode(dir.path(), "p", Mode::Off).unwrap();
        Runner::new(dir.path()).tick(&mac(vec![]));
        let modes = knightwatch::load(dir.path()).unwrap().modes;
        assert_eq!(modes.keys().collect::<Vec<_>>(), ["p"]);
    }

    #[test]
    fn stop_ends_the_review_in_flight_and_starts_nothing_until_resume() {
        use crate::stop::Halt;
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        let review = Arc::clone(&m.review.lock().unwrap());
        m.paused.store(true, Ordering::SeqCst);
        r.halt();
        assert!(review.cancelled.load(Ordering::SeqCst));
        assert_eq!(load(dir.path())[0].state, State::Pending);
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a"], "nothing starts while stopped");
        m.paused.store(false, Ordering::SeqCst);
        r.tick(&m);
        assert_eq!(
            heads(&m),
            ["#1 a", "#1 a"],
            "the cut-off review runs after Resume"
        );
    }

    #[test]
    fn nothing_starts_until_setup_is_ready() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        m.unready.store(true, Ordering::SeqCst);
        let r = Runner::new(dir.path());
        r.tick(&m);
        assert!(heads(&m).is_empty());
        m.unready.store(false, Ordering::SeqCst);
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a"]);
    }
    #[test]
    fn stop_never_waits_behind_a_pass_reading_prs() {
        use crate::stop::Halt;
        use std::sync::mpsc::channel;
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        let review = Arc::clone(&m.review.lock().unwrap());
        let (entered, inside) = channel();
        let (release, hold) = channel();
        *m.entered.lock().unwrap() = Some(entered);
        *m.hold.lock().unwrap() = Some(hold);
        std::thread::scope(|s| {
            s.spawn(|| r.tick(&m));
            inside.recv().unwrap();
            let (done, halted) = channel();
            let (r, m) = (&r, &m);
            s.spawn(move || {
                m.paused.store(true, Ordering::SeqCst);
                r.halt();
                done.send(()).unwrap();
            });
            let waited = halted.recv_timeout(Duration::from_secs(5));
            release.send(()).unwrap();
            assert!(waited.is_ok(), "Stop waited for gh to answer");
        });
        assert!(review.cancelled.load(Ordering::SeqCst));
        assert_eq!(heads(&m), ["#1 a"], "nothing started after the Stop");
    }

    #[test]
    fn no_prs_are_read_until_the_cli_is_installed() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        m.uninstalled.store(true, Ordering::SeqCst);
        let r = Runner::new(dir.path());
        r.tick(&m);
        assert_eq!(m.lists.load(Ordering::SeqCst), 0);
        assert!(heads(&m).is_empty());
        m.uninstalled.store(false, Ordering::SeqCst);
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a"]);
    }

    #[test]
    fn a_review_that_ignores_sigterm_is_killed_after_the_grace() {
        use std::os::unix::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let trapped = dir.path().join("trapped");
        let child = std::process::Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; touch \"$0\"; sleep 60"])
            .arg(&trapped)
            .process_group(0)
            .spawn()
            .unwrap();
        let mut review = Cli(child);
        let waited = std::time::Instant::now();
        while !trapped.exists() {
            assert!(
                waited.elapsed() < Duration::from_secs(10),
                "the shell never set its trap"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        let started = std::time::Instant::now();
        review.cancel();
        let took = started.elapsed();
        assert!(took >= GRACE, "SIGTERM ended it: the trap wasn't tested");
        assert!(
            took < GRACE + Duration::from_secs(5),
            "cancel waited {took:?}"
        );
        assert_eq!(review.finished(), Some(false));
    }
    #[test]
    fn nothing_starts_after_quit_or_while_a_cancelled_review_is_ending() {
        use crate::stop::Halt;
        use std::sync::mpsc::channel;
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        let (end, slow) = channel();
        *m.review.lock().unwrap().slow.lock().unwrap() = Some(slow);
        std::thread::scope(|s| {
            let halting = s.spawn(|| r.halt());
            while !m.review.lock().unwrap().cancelled.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
            r.tick(&m);
            end.send(()).unwrap();
            halting.join().unwrap();
        });
        assert_eq!(
            heads(&m),
            ["#1 a"],
            "nothing started while the old review was ending"
        );
        r.tick(&m);
        assert_eq!(
            heads(&m),
            ["#1 a", "#1 a"],
            "it runs again once it has ended"
        );
        r.quit();
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a", "#1 a"], "nothing starts after quit");
        assert_eq!(
            load(dir.path())[0].state,
            State::Pending,
            "it runs at the next launch"
        );
    }
}
