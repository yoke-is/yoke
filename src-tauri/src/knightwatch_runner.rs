//! Reviews new PR heads on their own for projects set to Automatic: about once a minute it
//! reads each such repository's open PRs, queues every head it hasn't seen, and runs the
//! oldest queued review, one at a time, with the local Knightwatch CLI (`--no-post`). A separate
//! configured GitHub App may post its result afterwards. A review asked for in Deploy joins the same
//! queue, ahead of the automatic ones, in Automatic and On request projects; Off refuses it and
//! drops one still waiting. The queue is kept in `knightwatch-queue.json` so a head is
//! reviewed once across restarts; a review that was running when Yoke quit runs again. One
//! that fails to start is tried again on the next passes, up to three times, before it shows
//! Failed; Review now in the Deploy tab gives it its tries back.
//! Global Stop starts nothing and ends the review in flight, as quitting Yoke does.
//! Known limit: the CLI's `review pr` takes no commit, so it reviews the PR's head when it
//! starts; a head that moved after it was queued is reviewed at the newer commit, which is
//! then queued too.
use crate::knightwatch::{self, Job, Mode, OpenPr, State};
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
/// How many times a review that fails to start is tried, one pass apart, before it shows Failed.
const MAX_STARTS: u8 = 3;

/// One queued review. Kept as a list, oldest first: JSON can't key a map by a `Job`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    pub job: Job,
    pub state: State,
    /// The project the person asked for this one in: it starts first, and without Automatic.
    #[serde(default)]
    pub requested: Option<String>,
    /// How many times it failed to start; at `MAX_STARTS` it shows Failed.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub failed_starts: u8,
}

fn is_zero(n: &u8) -> bool {
    *n == 0
}

/// One open PR and what its review here is doing: waiting, running, failed, or nothing now.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Pull {
    pub number: u64,
    pub title: String,
    pub head: String,
    pub review: Option<State>,
}

/// What the Deploy tab offers reviews of.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Pulls {
    pub mode: Mode,
    pub pulls: Vec<Pull>,
}

/// One repository's open PRs, and whether its new heads are queued without being asked.
struct Open {
    repo: String,
    prs: Vec<OpenPr>,
    automatic: bool,
}

/// What a pass read. `on` is the id of every project that exists and isn't Off.
#[derive(Default)]
struct Read {
    open: Vec<Open>,
    on: BTreeSet<String>,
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
    /// The local review completed, but publication was not confirmed.
    fn posting_failed(&self) -> bool {
        false
    }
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
                let state = if ended {
                    State::Done
                } else if inner.running.as_ref().is_some_and(|r| r.posting_failed()) {
                    State::PostFailed
                } else {
                    State::Failed
                };
                inner.running = None;
                for e in entries.iter_mut().filter(|e| e.state == State::Running) {
                    e.state = state;
                }
            }
            let (automatic, asked) = match read {
                Ok(Some(read)) => {
                    // Its project was removed or turned Off since: forget the request, so it
                    // can't start later when a project on this repository is turned on.
                    entries.retain(|e| {
                        let asked_in = e.requested.as_ref();
                        e.state != State::Pending || asked_in.is_none_or(|id| read.on.contains(id))
                    });
                    merge(entries, read.open)
                }
                Ok(None) => Default::default(),
                Err(e) => {
                    crate::applog::write(&format!("Knightwatch: no reviews started: {e}"));
                    Default::default()
                }
            };
            if *entries != before {
                self.save(entries);
            }
            let idle = inner.running.is_none() && !world.paused();
            idle.then(|| {
                entries
                    .iter()
                    .filter(|e| {
                        e.state == State::Pending
                            && (automatic.contains(&e.job.repo)
                                || e.requested.is_some() && asked.contains(&e.job.repo))
                    })
                    // The oldest the person asked for, else the oldest; one that failed to start
                    // waits behind the others of its kind while it's tried again.
                    .min_by_key(|e| (e.requested.is_none(), e.failed_starts))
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
                    "Knightwatch: reviewing {} #{} at {} ({})",
                    job.repo,
                    job.pr,
                    job.head,
                    if entries[i].requested.is_some() {
                        "requested"
                    } else {
                        "Automatic"
                    }
                ));
                inner.running = Some(review);
                entries[i].state = State::Running;
            }
            Err(e) => {
                // A spawn can fail for a moment (the Mac under load): it is tried again on the
                // next passes, and shows Failed only once its tries are used up.
                let entry = &mut entries[i];
                entry.failed_starts = entry.failed_starts.saturating_add(1);
                let last = entry.failed_starts >= MAX_STARTS;
                if last {
                    entry.state = State::Failed;
                }
                crate::applog::write(&format!(
                    "Knightwatch: couldn't start a review of {} #{} (try {} of {MAX_STARTS}{}): {e}",
                    job.repo,
                    job.pr,
                    entry.failed_starts,
                    if last { ", giving up" } else { "" }
                ));
            }
        }
        self.save(entries);
    }

    /// The open PRs of each repository that is Automatic or has a review the person asked for,
    /// where the list could be read. None until the CLI is installed: nothing is read. A mode
    /// file that can't be read starts no reviews.
    fn read(&self, world: &dyn World) -> Result<Option<Read>, String> {
        if !world.installed() {
            return Ok(None);
        }
        let projects = world.projects()?;
        let ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
        if let Err(e) = knightwatch::forget_removed(&self.dir, &ids) {
            return Err(format!("Knightwatch settings are unreadable: {e}"));
        }
        let settings = knightwatch::load(&self.dir).map_err(|e| e.to_string())?;
        // A repository two projects share is reviewed once, if either is Automatic.
        let repos = |wanted: &dyn Fn(Mode) -> bool| -> BTreeSet<String> {
            projects
                .iter()
                .filter(|p| wanted(settings.mode(&p.id)))
                .filter_map(|p| p.repo.clone())
                .collect()
        };
        let automatic = repos(&|m| m == Mode::Automatic);
        let allowed = repos(&|m| m != Mode::Off);
        let on = projects
            .iter()
            .filter(|p| settings.mode(&p.id) != Mode::Off)
            .map(|p| p.id.clone())
            .collect();
        let waiting: BTreeSet<String> = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let entries = inner.entries.get_or_insert_with(|| load(&self.dir));
            entries
                .iter()
                .filter(|e| e.requested.is_some() && e.state == State::Pending)
                .map(|e| e.job.repo.clone())
                .collect()
        };
        let open = allowed
            .iter()
            .filter(|repo| automatic.contains(*repo) || waiting.contains(*repo))
            .filter_map(|repo| {
                let mut prs = world.open_prs(repo).ok()?;
                prs.sort_by_key(|pr| pr.number);
                Some(Open {
                    repo: repo.clone(),
                    prs,
                    automatic: automatic.contains(repo),
                })
            })
            .collect();
        Ok(Some(Read { open, on }))
    }

    /// A project's repository and mode; None when it isn't a GitHub.com project on this Mac.
    fn project(&self, world: &dyn World, id: &str) -> Result<Option<(String, Mode)>, String> {
        let repo = world
            .projects()?
            .into_iter()
            .find(|p| p.id == id)
            .and_then(|p| p.repo);
        let Some(repo) = repo else { return Ok(None) };
        let settings = knightwatch::load(&self.dir).map_err(|_| {
            "Can't read Knightwatch settings. Fix or delete knightwatch.json in Yoke's data folder."
                .to_string()
        })?;
        Ok(Some((repo, settings.mode(id))))
    }

    /// The project's open PRs, newest first, with what each one's review here is doing. GitHub
    /// isn't read for an Off project, so none are listed.
    pub fn pulls(&self, world: &dyn World, id: &str) -> Result<Option<Pulls>, String> {
        let Some((repo, mode)) = self.project(world, id)? else {
            return Ok(None);
        };
        if mode == Mode::Off {
            let pulls = Vec::new();
            return Ok(Some(Pulls { mode, pulls }));
        }
        let mut open = world.open_prs(&repo)?;
        open.sort_by_key(|pr| std::cmp::Reverse(pr.number));
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let entries = inner.entries.get_or_insert_with(|| load(&self.dir));
        let review = |pr: &OpenPr| {
            let of_pr = || {
                entries
                    .iter()
                    .filter(|e| e.job.repo == repo && e.job.pr == pr.number)
            };
            // One under review shows even after the head moved on.
            if of_pr().any(|e| e.state == State::Running) {
                return Some(State::Running);
            }
            let e = of_pr().find(|e| e.job == job(&repo, pr))?;
            match e.state {
                // Queued while Automatic, then the mode changed: it won't start.
                State::Pending if mode == Mode::OnRequest && e.requested.is_none() => None,
                State::Done => None,
                state => Some(state),
            }
        };
        let pulls = open
            .iter()
            .map(|pr| Pull {
                number: pr.number,
                title: pr.title.clone(),
                head: pr.head_ref_oid.clone(),
                review: review(pr),
            })
            .collect();
        Ok(Some(Pulls { mode, pulls }))
    }

    /// Queue the review the person asked for. The next pass starts it; a review that failed or
    /// finished at this head is queued again, and one already running is left alone.
    pub fn request(&self, world: &dyn World, id: &str, number: u64) -> Result<(), String> {
        let Some((repo, mode)) = self.project(world, id)? else {
            return Err("Reviews need a project on this Mac with its origin on GitHub.com.".into());
        };
        if mode == Mode::Off {
            return Err("Knightwatch is off for this project. Change it in Settings first.".into());
        }
        let open = world.open_prs(&repo)?;
        let Some(pr) = open.iter().find(|pr| pr.number == number) else {
            return Err(format!("Pull request #{number} is no longer open."));
        };
        if !world.ready() {
            return Err("Knightwatch isn't set up on this Mac yet.".into());
        }
        let job = job(&repo, pr);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let entries = inner.entries.get_or_insert_with(|| load(&self.dir));
        match entries.iter_mut().find(|e| e.job == job) {
            Some(e) if e.state == State::Running => {}
            Some(e) => {
                e.state = State::Pending;
                e.requested = Some(id.into());
                e.failed_starts = 0;
            }
            None => entries.push(Entry {
                job,
                state: State::Pending,
                requested: Some(id.into()),
                failed_starts: 0,
            }),
        }
        self.save(entries);
        Ok(())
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

/// The review of `pr` at its current head and base.
fn job(repo: &str, pr: &OpenPr) -> Job {
    Job {
        repo: repo.into(),
        pr: pr.number,
        head: pr.head_ref_oid.clone(),
        base: pr.base_ref_oid.clone(),
        post: false,
    }
}

/// Queue each Automatic repository's new heads, move a waiting request to its PR's newest head,
/// and drop the heads that are no longer open. Returns the repositories that may start reviews:
/// the Automatic ones, then every one read, where only what the person asked for may start.
fn merge(entries: &mut Vec<Entry>, read: Vec<Open>) -> (BTreeSet<String>, BTreeSet<String>) {
    let (mut automatic, mut asked) = (BTreeSet::new(), BTreeSet::new());
    for open in read {
        let (repo, prs) = (open.repo, open.prs);
        for pr in &prs {
            let now = job(&repo, pr);
            let moved = entries.iter().position(|e| {
                e.requested.is_some()
                    && e.state == State::Pending
                    && e.job.repo == repo
                    && e.job.pr == pr.number
                    && e.job != now
            });
            let Some(i) = moved else { continue };
            match entries.iter().position(|e| e.job == now) {
                Some(j) => {
                    if entries[j].state != State::Running {
                        entries[j].state = State::Pending;
                        entries[j].requested = entries[i].requested.clone();
                        entries[j].failed_starts = 0;
                    }
                    entries.remove(i);
                }
                // A new head is a new review, with all its tries.
                None => {
                    entries[i].job = now;
                    entries[i].failed_starts = 0;
                }
            }
        }
        if open.automatic {
            let mut queue: knightwatch::Queue =
                entries.iter().map(|e| (e.job.clone(), e.state)).collect();
            knightwatch::plan(Mode::Automatic, &repo, &prs, false, &mut queue);
            for pr in &prs {
                let job = job(&repo, pr);
                if queue.contains_key(&job) && !entries.iter().any(|e| e.job == job) {
                    entries.push(Entry {
                        job,
                        state: State::Pending,
                        requested: None,
                        failed_starts: 0,
                    });
                }
            }
            automatic.insert(repo.clone());
        }
        // A head no longer open won't be reviewed; one under review finishes first.
        entries.retain(|e| {
            e.job.repo != repo
                || e.state == State::Running
                || prs.iter().any(|pr| job(&repo, pr) == e.job)
        });
        asked.insert(repo);
    }
    (automatic, asked)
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
            // 0 is approved and 1 is not approved: both are finished reviews.
            Ok(Some(status)) => Some(matches!(status.code(), Some(0 | 1))),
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

/// The CLI exits before a posting-only worker can load the App credential. Network requests
/// do not hold the runner lock, so Stop can prevent posting while authentication is in flight.
struct Posting {
    cli: Cli,
    poster: Option<Box<dyn FnOnce() -> Result<(), &'static str> + Send>>,
    receiver: Option<std::sync::mpsc::Receiver<bool>>,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
impl Review for Posting {
    fn finished(&mut self) -> Option<bool> {
        if let Some(receiver) = &self.receiver {
            return match receiver.try_recv() {
                Ok(done) => Some(done),
                Err(std::sync::mpsc::TryRecvError::Empty) => None,
                Err(_) => Some(false),
            };
        }
        match self.cli.finished() {
            Some(true) => {
                let (sender, receiver) = std::sync::mpsc::channel();
                self.receiver = Some(receiver);
                let poster = self.poster.take()?;
                // one-shot: publish this completed review, checking cancellation before each request.
                std::thread::spawn(move || {
                    let result = poster();
                    if let Err(message) = result {
                        crate::applog::write(&format!("Knightwatch: the local review ended, but App posting failed: {message}"));
                    }
                    let _ = sender.send(result.is_ok());
                });
                None
            }
            other => other,
        }
    }
    fn posting_failed(&self) -> bool {
        self.receiver.is_some()
    }
    fn cancel(&mut self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.cli.cancel();
    }
}
impl Drop for Posting {
    fn drop(&mut self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

// Saved queue data cannot turn the review agent into a credential-bearing poster.
fn local_args(job: &Job) -> Vec<String> {
    let mut local = job.clone();
    local.post = false;
    local.args()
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
            "gh pr list -R {} --state open --limit 100 --json number,title,headRefOid,baseRefOid",
            crate::quote::sh_quote(repo)
        );
        let out = login_shell(&cmd)
            .stderr(std::process::Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(format!(
                "Couldn't read the open pull requests of {repo}. Check this Mac's GitHub sign-in."
            ));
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
        let home = std::env::var_os("HOME").ok_or("This Mac has no home directory.")?;
        let snapshot = crate::knightwatch_post::Snapshot::new(Path::new(&home), job);
        let tool = crate::knightwatch_setup::tool_path(self.bridge.store().dir());
        let mut words = vec![crate::quote::sh_quote(&tool.to_string_lossy())];
        words.extend(local_args(job).iter().map(|a| crate::quote::sh_quote(a)));
        let child = login_shell(&format!("exec {}", words.join(" ")))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stopped = cancelled.clone();
        let job = job.clone();
        Ok(Box::new(Posting {
            cli: Cli(child),
            poster: Some(Box::new(move || {
                crate::knightwatch_post::completed(&job, &snapshot, &stopped)
            })),
            receiver: None,
            cancelled,
        }))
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
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn saved_post_flags_cannot_give_the_review_subprocess_posting_access() {
        for post in [false, true] {
            let target = Job {
                repo: "acme/widgets".into(),
                pr: 7,
                head: "a".repeat(40),
                base: "b".repeat(40),
                post,
            };
            assert_eq!(
                local_args(&target).last().map(String::as_str),
                Some("--no-post")
            );
        }
    }

    #[test]
    fn a_posting_worker_does_not_hold_up_stop() {
        use std::os::unix::process::CommandExt;
        let child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .process_group(0)
            .spawn()
            .unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let check = cancelled.clone();
        let (started, begun) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let mut review = Posting {
            cli: Cli(child),
            cancelled,
            receiver: None,
            poster: Some(Box::new(move || {
                started.send(()).unwrap();
                wait.recv().unwrap();
                if check.load(Ordering::SeqCst) {
                    Err("Stopped")
                } else {
                    Ok(())
                }
            })),
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while review.receiver.is_none() && std::time::Instant::now() < deadline {
            assert_eq!(review.finished(), None);
            std::thread::sleep(Duration::from_millis(5));
        }
        begun.recv_timeout(Duration::from_secs(5)).unwrap();
        review.cancel();
        // Releasing only after cancel returns proves it didn't join a slow posting worker.
        release.send(()).unwrap();
        loop {
            if let Some(done) = review.finished() {
                assert!(!done);
                assert!(review.posting_failed());
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[derive(Default)]
    struct Flags {
        ended: Mutex<Option<bool>>,
        cancelled: AtomicBool,
        cancelling: Mutex<Option<std::sync::mpsc::Sender<()>>>,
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
            if let Some(cancelling) = self.0.cancelling.lock().unwrap().take() {
                let _ = cancelling.send(());
            }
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
        /// How many of the next starts fail, as a transient spawn error does.
        start_fails: AtomicUsize,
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
            let fails = self.start_fails.load(Ordering::SeqCst);
            if fails > 0 {
                self.start_fails.store(fails - 1, Ordering::SeqCst);
                return Err("couldn't spawn the CLI".into());
            }
            self.started.lock().unwrap().push(job.clone());
            let flags = Arc::new(Flags::default());
            *self.review.lock().unwrap() = Arc::clone(&flags);
            Ok(Box::new(Fake(flags)))
        }
    }

    fn pr(number: u64, head: &str) -> OpenPr {
        OpenPr {
            number,
            title: format!("PR {number}"),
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

    /// The saved queue as written, without `load` turning a running review back to waiting.
    fn states(dir: &Path) -> Vec<(u64, State)> {
        let saved: Vec<Entry> = crate::store::read_json(&dir.join(FILE)).unwrap().unwrap();
        saved.iter().map(|e| (e.job.pr, e.state)).collect()
    }

    #[test]
    fn a_review_that_fails_to_start_is_tried_again_on_later_passes() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(3, "a")]);
        m.start_fails
            .store(MAX_STARTS as usize - 1, Ordering::SeqCst);
        for _ in 1..MAX_STARTS {
            // A new runner each pass, as after a restart: the tries used are kept.
            Runner::new(dir.path()).tick(&m);
            assert!(heads(&m).is_empty());
            assert_eq!(
                states(dir.path()),
                [(3, State::Pending)],
                "it waits for another try"
            );
        }
        let r = Runner::new(dir.path());
        r.tick(&m);
        assert_eq!(heads(&m), ["#3 a"], "the last try starts it");
        assert_eq!(states(dir.path()), [(3, State::Running)]);
    }

    #[test]
    fn a_review_that_fails_to_start_waits_behind_the_others_and_a_new_head_gets_all_its_tries() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a"), pr(2, "b")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        r.request(&m, "p", 2).unwrap();
        m.start_fails
            .store(MAX_STARTS as usize - 1, Ordering::SeqCst);
        r.tick(&m);
        r.tick(&m);
        assert!(heads(&m).is_empty());
        // #1 failed once, then #2 (no failures yet) went ahead and failed too.
        let tries: Vec<_> = load(dir.path())
            .iter()
            .map(|e| (e.job.pr, e.failed_starts))
            .collect();
        assert_eq!(tries, [(1, 1), (2, 1)]);
        *m.open.lock().unwrap() = vec![pr(1, "a2"), pr(2, "b")];
        r.tick(&m);
        assert_eq!(
            heads(&m),
            ["#1 a2"],
            "the moved head starts with its tries back"
        );
        let saved = r.inner.lock().unwrap().entries.clone().unwrap();
        let tries: Vec<_> = saved
            .iter()
            .map(|e| (e.job.head.as_str(), e.failed_starts))
            .collect();
        assert_eq!(tries, [("a2", 0), ("b", 1)]);
    }

    #[test]
    fn a_request_carried_onto_a_head_that_used_up_its_tries_gets_them_back() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        // The newer head already failed to start every time, from an earlier request.
        let mut saved = load(dir.path());
        saved.push(Entry {
            job: job("o/r", &pr(1, "a2")),
            state: State::Failed,
            requested: None,
            failed_starts: MAX_STARTS,
        });
        write_json(&dir.path().join(FILE), &saved).unwrap();
        let r = Runner::new(dir.path());
        *m.open.lock().unwrap() = vec![pr(1, "a2")];
        m.start_fails.store(1, Ordering::SeqCst);
        r.tick(&m);
        assert_eq!(
            states(dir.path()),
            [(1, State::Pending)],
            "one failure isn't its last"
        );
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a2"]);
    }

    #[test]
    fn a_review_that_never_starts_fails_after_its_tries_until_asked_again() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(3, "a")]);
        m.start_fails.store(usize::MAX, Ordering::SeqCst);
        let r = Runner::new(dir.path());
        for _ in 0..MAX_STARTS + 2 {
            r.tick(&m);
        }
        assert_eq!(states(dir.path()), [(3, State::Failed)]);
        // Asking again in the Deploy tab gives it its tries back.
        m.start_fails
            .store(MAX_STARTS as usize - 1, Ordering::SeqCst);
        r.request(&m, "p", 3).unwrap();
        for _ in 0..MAX_STARTS {
            r.tick(&m);
        }
        assert_eq!(heads(&m), ["#3 a"]);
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

    fn on_request(dir: &Path) {
        knightwatch::set_mode(dir, "p", Mode::OnRequest).unwrap();
    }

    fn shown(r: &Runner, m: &Mac) -> Vec<(u64, Option<State>)> {
        let pulls = r.pulls(m, "p").unwrap().unwrap().pulls;
        pulls.into_iter().map(|p| (p.number, p.review)).collect()
    }

    #[test]
    fn on_request_reviews_only_the_pr_the_person_asked_for() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a"), pr(2, "b")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        assert!(heads(&m).is_empty());
        r.request(&m, "p", 2).unwrap();
        assert_eq!(shown(&r, &m), [(2, Some(State::Pending)), (1, None)]);
        // The request outlives a restart that lands before it starts.
        let r = Runner::new(dir.path());
        r.tick(&m);
        assert_eq!(heads(&m), ["#2 b"]);
        r.request(&m, "p", 2).unwrap();
        assert_eq!(shown(&r, &m), [(2, Some(State::Running)), (1, None)]);
        finish(&m, true);
        r.tick(&m);
        r.tick(&m);
        assert_eq!(heads(&m), ["#2 b"], "#1 was never asked for");
        assert_eq!(shown(&r, &m), [(2, None), (1, None)]);
    }

    #[test]
    fn a_request_goes_ahead_of_the_automatic_queue_and_reruns_a_failed_review() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a"), pr(2, "b"), pr(3, "c")]);
        let r = Runner::new(dir.path());
        r.tick(&m);
        finish(&m, false);
        r.request(&m, "p", 3).unwrap();
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a", "#3 c"]);
        assert_eq!(shown(&r, &m)[2], (1, Some(State::Failed)));
        r.request(&m, "p", 1).unwrap();
        finish(&m, true);
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a", "#3 c", "#1 a"]);
    }

    #[test]
    fn a_request_follows_its_pr_to_a_new_head_and_ends_when_it_closes() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a"), pr(2, "b")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        r.request(&m, "p", 2).unwrap();
        *m.open.lock().unwrap() = vec![pr(1, "a2")];
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a2"]);
        assert_eq!(load(dir.path()).len(), 1, "the closed #2 is dropped");
    }

    #[test]
    fn off_refuses_a_request_and_forgets_one_still_waiting() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        knightwatch::set_mode(dir.path(), "p", Mode::Off).unwrap();
        assert!(r.request(&m, "p", 1).unwrap_err().contains("off"));
        let reads = m.lists.load(Ordering::SeqCst);
        assert!(shown(&r, &m).is_empty());
        r.tick(&m);
        assert_eq!(m.lists.load(Ordering::SeqCst), reads, "Off reads nothing");
        on_request(dir.path());
        r.tick(&m);
        assert!(heads(&m).is_empty(), "turning it back on starts nothing");
    }

    #[test]
    fn a_request_outlives_a_pass_that_couldnt_read_the_projects_origin() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        *m.projects.lock().unwrap() = vec![("p".into(), None)];
        r.tick(&m);
        *m.projects.lock().unwrap() = vec![("p".into(), Some("o/r".into()))];
        r.tick(&m);
        assert_eq!(heads(&m), ["#1 a"]);
    }

    #[test]
    fn a_removed_projects_request_never_starts_for_another_project() {
        let dir = tempfile::tempdir().unwrap();
        on_request(dir.path());
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        r.request(&m, "p", 1).unwrap();
        *m.projects.lock().unwrap() = vec![("new".into(), Some("o/r".into()))];
        knightwatch::set_mode(dir.path(), "new", Mode::OnRequest).unwrap();
        r.tick(&m);
        assert!(heads(&m).is_empty());
        assert!(load(dir.path()).is_empty());
    }

    #[test]
    fn a_request_that_cant_run_says_why_and_queues_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        let r = Runner::new(dir.path());
        assert!(r
            .request(&m, "p", 9)
            .unwrap_err()
            .contains("no longer open"));
        assert!(r.request(&m, "gone", 1).unwrap_err().contains("GitHub.com"));
        assert_eq!(r.pulls(&m, "gone").unwrap(), None);
        m.unready.store(true, Ordering::SeqCst);
        assert!(r.request(&m, "p", 1).unwrap_err().contains("set up"));
        assert!(load(dir.path()).is_empty());
    }

    #[test]
    fn not_approved_is_a_finished_review_and_only_other_exits_failed() {
        for (code, finished) in [(0, true), (1, true), (2, false), (127, false)] {
            let mut child = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("exit {code}")])
                .spawn()
                .unwrap();
            child.wait().unwrap();
            assert_eq!(Cli(child).finished(), Some(finished), "exit {code}");
        }
    }

    #[test]
    fn a_queue_saved_before_requests_existed_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let old = r#"[{"job":{"repo":"o/r","pr":1,"head":"a","base":"base","post":false},"state":"done"}]"#;
        std::fs::write(dir.path().join(FILE), old).unwrap();
        let entries = load(dir.path());
        assert_eq!((entries.len(), entries[0].requested.is_none()), (1, true));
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
    fn stop_reaches_later_pieces_and_the_window_while_a_review_is_ending() {
        use std::sync::mpsc::channel;

        let dir = tempfile::tempdir().unwrap();
        let m = mac(vec![pr(1, "a")]);
        let runner = Arc::new(Runner::new(dir.path()));
        runner.tick(&m);
        let review = Arc::clone(&m.review.lock().unwrap());
        let (cancelling, entered) = channel();
        let (release, hold) = channel();
        *review.cancelling.lock().unwrap() = Some(cancelling);
        *review.slow.lock().unwrap() = Some(hold);

        let stop = Arc::new(crate::stop::Stop::load(dir.path()));
        let cancelling_runner = Arc::clone(&runner);
        stop.set_cleanup(move || crate::stop::Halt::halt(cancelling_runner.as_ref()));
        let (piece, halted) = channel();
        stop.subscribe(move |stopped| {
            if stopped {
                let _ = piece.send(());
            }
        });
        let (window, changed) = channel();
        let watched = Arc::clone(&review);
        stop.watch(move || {
            let _ = window.send(watched.cancelled.load(Ordering::SeqCst));
        });

        std::thread::scope(|scope| {
            let stopping = scope.spawn(|| stop.stop("key"));
            let started = entered.recv_timeout(Duration::from_secs(3));
            let piece_stopped = halted.recv_timeout(Duration::from_secs(2));
            let window_notified = changed.recv_timeout(Duration::from_secs(2));
            let waiting = !stop.state().settled;
            let resume_held = stop.resume(&[]).is_err();
            drop(release);

            assert!(stopping.join().unwrap().stopped);
            assert!(started.is_ok(), "KnightWatch cancellation never started");
            assert!(
                piece_stopped.is_ok(),
                "a later piece waited for KnightWatch"
            );
            assert_eq!(
                window_notified,
                Ok(false),
                "the window waited for KnightWatch"
            );
            assert!(
                waiting && resume_held,
                "Resume must wait for the review to end"
            );
        });
        assert_eq!(changed.recv_timeout(Duration::from_secs(2)), Ok(true));
        assert!(stop.state().settled && !stop.resume(&[]).unwrap().stopped);
        runner.quit();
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
