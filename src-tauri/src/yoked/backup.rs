//! Saves what an agent commits as it goes: each commit on the task it took goes to the task's own
//! branch on the project's git remote ([`super::wip`]) within moments, and one that didn't go is
//! tried again every [`Every::again`]. The next agent to take the task is given that branch's work
//! to start from.
//!
//! Kept in `backup.json`: where each project's repository and remote are, as they were when the app
//! named the project's folder; what its owner was asked about a remote anyone may read; and each take's
//! commits, with why the last one isn't on the remote while it isn't. An agent can write its
//! project's `.git`, so a remote that changed since is asked about too, whoever can read it, and so is one
//! read only once an agent had been there.
//!
//! What can't be told apart isn't sent: two of the node's agents running in one checkout share its
//! commits, so neither one's go. Nothing goes while everything is stopped, or once this Mac lost the task. An
//! agent that ended by itself has its last commit sent while the lease still stands.

use super::agents::Agent;
use super::contract::{valid_id, Machine, IDS_KEPT_DAYS, PUSH_EVERY_SECS};
use super::log::now_secs;
use super::pairing::write_atomic;
use super::wip::{self, Pushed, Visibility, Wip};
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const BACKUP_FILE: &str = "backup.json";
/// How long an agent's call waits for the remote: before it hears it has the task, and before the
/// server hears it is done. Also how long the loop that looks for everyone's work reads for one take
/// or one project.
const CALL: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(50);

/// How often the node looks.
#[derive(Clone, Copy, Debug)]
pub struct Every {
    /// For a new commit.
    pub look: Duration,
    /// To try again a commit that didn't go.
    pub again: Duration,
}

impl Every {
    /// The default, with [`Every::again`] as `machine.json` sets it.
    pub fn new(machine: &Machine) -> Every {
        Every {
            look: Duration::from_secs(2),
            again: Duration::from_secs(machine.push_every_secs.unwrap_or(PUSH_EVERY_SECS)),
        }
    }
}

const ASKED: &str = "The project's git remote may be public, or not the one you set, and you haven't said yet whether agents' work may go there.";
const REFUSED: &str = "You chose not to save agents' work to the project's git remote.";
const NO_REPO: &str = "The project's folder isn't a git repository this Mac's node can read.";
const NO_REMOTE: &str =
    "The project has no git remote named origin with an https or ssh address, or its address has a name or password in it.";
const UNSAID: &str =
    "The address of the project's git remote couldn't be read. It is looked for again.";
const NO_FOLDER: &str = "The app hasn't told this Mac's node where the project is.";
const MOVED: &str = "The project's folder now belongs to another git repository.";
const SHARED: &str =
    "Another agent works in the same folder, so whose commits are whose can't be told.";
const BEHIND: &str =
    "The task's branch holds work this agent wasn't told of, and it is never overwritten.";
const FAILED: &str =
    "The last push to the project's git remote didn't go through. It is tried again.";
const UNREACHED: &str = "The project's git remote couldn't be reached. It is tried again.";
const STOPPED: &str = "Everything was stopped before the last commit was pushed.";
const ENDED: &str =
    "The agent's hold on the task ended before its last commit was seen to be saved.";

const FINISHED: &str =
    "The agent finished before its last commit was seen to be saved, and it isn't tried again. The commit is in the agent's folder on this Mac.";
const UNREAD: &str = "The agent's folder, or git's log of it, couldn't be read, so its last commit may not be saved.";
const MIDWAY: &str =
    "The agent's folder is in the middle of a rebase. Its commits are saved once that is done.";
const OUTSIDE: &str =
    "The agent's folder is in another git repository than the project's, so its commits can't be saved.";
const ELSEWHERE: &str =
    "The agent's folder holds new commits that weren't made there and that no remote is known to have. Whose they are can't be told, so they aren't sent.";
const PARTIAL: &str =
    "The project's folder doesn't hold its whole history (a shallow or partial clone), so commits made there can't be saved.";

const BORROWS: &str =
    "The project's folder uses files of another git repository (as a clone made with --reference or --shared does), so commits made there can't be saved.";
const SHA256: &str =
    "The project's git repository uses SHA-256, which Yoke can't save commits from.";

/// The reasons that would have passed had there been another try.
const PASSING: [&str; 6] = [FAILED, UNREACHED, UNSAID, STOPPED, ASKED, MIDWAY];

/// A project's repository and remote, as read when the app named its folder.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Repo {
    /// The project's folder as the app named it then.
    folder: String,
    git_dir: PathBuf,
    remote: String,
    /// An agent had been there before they were read, and may have written them.
    unsure: bool,
}

/// A push that may have landed: `commit` sent to `remote`, to leave `tip` on the task's branch.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Unheard {
    remote: String,
    commit: String,
    tip: String,
}

/// One take of a task, and how much of its work was sent.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Take {
    project: String,
    task: String,
    name: String,
    folder: String,
    at: u64,
    /// What the checkout held when the agent took the task: none of it is the agent's work on it.
    base: Option<String>,
    /// Where the checkout was in its own log then ([`Wip::mark`]).
    mark: Option<String>,
    /// Whether the task's branch was read for earlier work.
    looked: bool,
    /// The earlier work it was told of.
    earlier: Option<String>,
    bundle: Option<PathBuf>,
    sent: Option<String>,
    /// The remote it went to.
    sent_to: Option<String>,
    /// What that push left on the task's branch: `sent`, or a commit on top of it.
    tip: Option<String>,
    /// The last push, until it is heard to land.
    unheard: Option<Unheard>,
    /// The commits made on the task that weren't on its branch at the last look; none when that
    /// couldn't be read.
    unsaved: Vec<String>,
    /// Why its last commit isn't on the remote.
    why: Option<String>,
    /// Its last commit went, and `why` is only of a remote set since.
    moved: bool,
    /// When this Mac was seen to no longer have the task under this take.
    over: Option<u64>,
}

impl Take {
    /// Whether `head`, which isn't what was sent, holds nothing of the agent's that is new: it is, or
    /// is before, what was sent, or what the agent began with.
    fn older(&self, wip: &Wip, head: &str) -> bool {
        let folder = Path::new(&self.folder);
        let repo = wip.repo(&self.project);
        let pushed = |tip: &String| wip.within(&repo, head, tip) == Some(true);
        let from = [&self.base, &self.earlier, &self.sent];
        from.into_iter()
            .flatten()
            .any(|c| c == head || wip.within(folder, head, c) == Some(true))
            || self.tip.as_ref().is_some_and(pushed)
    }

    /// What was committed on the task that isn't on its branch.
    fn pending(&self, wip: &Wip) -> Result<Pending, String> {
        let folder = Path::new(&self.folder);
        let mut made = wip.committed(folder, self.mark.as_deref(), self.at)?;
        made.commits.retain(|c| !self.older(wip, c));
        made.midway = made.midway.filter(|c| !self.older(wip, c));
        made.elsewhere = made.elsewhere.filter(|c| !self.older(wip, c));
        if let Some(c) = &made.elsewhere {
            if wip.on_a_remote(&self.project, folder, c)? {
                made.elsewhere = None;
            }
        }
        Ok(Pending(made))
    }

    /// Whether one made after `commit`, of `all` that were, is on the branch already.
    fn late(&self, wip: &Wip, all: &[String], commit: &str) -> bool {
        let repo = wip.repo(&self.project);
        let on = |c: &String| {
            let tip = self.tip.as_ref();
            tip.is_some_and(|tip| c == tip || wip.within(&repo, c, tip) == Some(true))
        };
        let after = all.iter().rev().take_while(|c| *c != commit);
        after.into_iter().any(on)
    }

    /// [`Take::pending`], without what is no news to an owner who chose not to save this work.
    fn news(&self, shared: &Shared, wip: &Wip) -> Result<Pending, String> {
        let mut pending = self.pending(wip)?;
        if shared.lock().backup.declined(&self.project) {
            pending.0.elsewhere = None;
        }
        Ok(pending)
    }

    /// [`Take::news`], read with no deadline.
    fn unsaved_now(&self, shared: &Arc<Shared>) -> Result<Pending, String> {
        wip(shared, || false).and_then(|w| self.news(shared, &w))
    }

    /// Whether the row left of commits that weren't made there is over: a remote has them all now.
    fn has_gone(&self, shared: &Arc<Shared>, until: Instant) -> bool {
        let project = shared
            .lock()
            .backup
            .saved
            .folders
            .get(&self.project)
            .cloned();
        let Ok(wip) = wip(shared, move || Instant::now() >= until) else {
            return false;
        };
        // The agent's worktree may be gone, and the project's folder has the same refs.
        let folders = [Some(&self.folder), project.as_ref()];
        let there = |c: &String| {
            let on = |f: &&String| wip.on_a_remote(&self.project, Path::new(f), c) == Ok(true);
            folders.iter().flatten().any(on)
        };
        !self.unsaved.is_empty() && self.unsaved.iter().all(there)
    }
}

struct Pending(wip::Made);

impl Pending {
    fn all(&self) -> Vec<String> {
        let made = &self.0;
        let rest = made.midway.iter().chain(&made.elsewhere);
        made.commits.iter().chain(rest).cloned().collect()
    }

    /// Whether all there is wasn't made there.
    fn only_elsewhere(&self) -> bool {
        self.0.commits.is_empty() && self.rest() == Some(ELSEWHERE)
    }

    /// Why what waits for no push isn't on the branch.
    fn rest(&self) -> Option<&'static str> {
        let made = &self.0;
        let elsewhere = made.elsewhere.as_ref().map(|_| ELSEWHERE);
        made.midway.as_ref().map(|_| MIDWAY).or(elsewhere)
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    /// Each project's folder, as the app last named it.
    folders: BTreeMap<String, String>,
    repos: BTreeMap<String, Repo>,
    /// The remote each project's owner is asked about.
    asks: BTreeMap<String, String>,
    /// Each remote a project's owner said no to.
    noes: BTreeMap<String, BTreeSet<String>>,
    /// The remote each project's work was last to go to, whose answer the app shows.
    goes: BTreeMap<String, String>,
    /// The remote each project's work last landed on.
    went: BTreeMap<String, String>,
    takes: BTreeMap<String, Take>,
    /// A file before this one didn't read, and what an owner said no to went with it: each project's
    /// remote is asked about.
    lost: bool,
}

impl Saved {
    /// What was saved in `dir`. A file that doesn't read is kept under another name too, and itself
    /// stays until the next save replaces it: with none, nobody would seem to have answered anything.
    fn read(dir: &Path) -> io::Result<Saved> {
        let b = match std::fs::read(dir.join(BACKUP_FILE)) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Saved::default()),
            Err(e) => return Err(e),
        };
        serde_json::from_slice(&b).or_else(|e| {
            let aside = format!("{BACKUP_FILE}.bad-{}", ulid::Ulid::new());
            write_atomic(dir, &aside, &b)?;
            eprintln!("yoked: {BACKUP_FILE} didn't read ({e}); kept as {aside}");
            Ok(Saved {
                lost: true,
                ..Saved::default()
            })
        })
    }
}

/// A take whose agent may have work to send.
pub(super) struct Working {
    pub id: String,
    pub project: String,
    pub task: String,
    pub agent: Agent,
    /// When the agent asked for it, in seconds.
    pub at: u64,
}

pub struct Backup {
    dir: PathBuf,
    saved: Saved,
    /// The takes being looked at or pushed now.
    busy: HashSet<String>,
    /// The agents asking for a task, which haven't heard yet whether they have it.
    telling: Vec<String>,
    /// When each commit of each take was last tried; none since the node started, or since
    /// something changed that it waited for.
    tried: HashMap<String, HashMap<String, Instant>>,
    /// [`CALL`], unless a test can't wait that long.
    pub(super) call: Duration,
    /// The projects whose folder was read since the app named it.
    read: HashSet<String>,
    pub(super) open: fn(&Path, &str) -> io::Result<Wip>,
    pub(super) seen: fn(&Wip, &str) -> Visibility,
}

impl Backup {
    pub fn open(dir: &Path) -> io::Result<Backup> {
        let saved = Saved::read(dir)?;
        let backup = Backup {
            dir: dir.to_path_buf(),
            saved,
            busy: HashSet::new(),
            telling: Vec::new(),
            tried: HashMap::new(),
            call: CALL,
            read: HashSet::new(),
            open: Wip::open,
            seen: Wip::visibility,
        };
        if backup.saved.lost {
            backup.save()?;
        }
        Ok(backup)
    }

    fn save(&self) -> io::Result<()> {
        let bytes = serde_json::to_vec_pretty(&self.saved)?;
        write_atomic(&self.dir, BACKUP_FILE, &bytes)
    }

    fn keep(&self) {
        if let Err(e) = self.save() {
            eprintln!("yoked: couldn't save {BACKUP_FILE}: {e}");
        }
    }

    /// The app says where projects are: a room's id and the project's folder. One it doesn't name
    /// keeps what was said before.
    pub(super) fn named(&mut self, folders: BTreeMap<String, String>) {
        let was = self.saved.folders.clone();
        let good = |(p, f): &(String, String)| valid_id(p) && f.starts_with('/');
        self.saved.folders.extend(folders.into_iter().filter(good));
        if self.saved.folders != was {
            self.tried.clear();
            self.read.clear();
            self.keep();
        }
    }

    /// Agent `id` is about to hear whether it has a task: nothing of its is looked at until it has
    /// been [`Backup::told`], as often as it asked.
    pub(super) fn telling(&mut self, id: &str) {
        self.telling.push(id.into());
    }

    pub(super) fn told(&mut self, id: &str) {
        if let Some(i) = self.telling.iter().position(|a| a == id) {
            self.telling.swap_remove(i);
        }
    }

    #[cfg(test)]
    pub(super) fn hold(&mut self, id: &str) {
        self.busy.insert(id.into());
    }

    /// As if the node hadn't noted take `id` yet.
    #[cfg(test)]
    pub(super) fn forget(&mut self, id: &str) {
        self.saved.takes.remove(id);
    }

    #[cfg(test)]
    pub(super) fn found(&mut self, id: &str, commit: &str) {
        self.saved.takes.get_mut(id).unwrap().unsaved = vec![commit.into()];
    }

    /// As if take `id` had begun `began` seconds sooner, and ended `ended` seconds sooner.
    #[cfg(test)]
    pub(super) fn ago(&mut self, id: &str, began: u64, ended: u64) {
        let t = self.saved.takes.get_mut(id).unwrap();
        t.at -= began;
        t.over = t.over.map(|at| at - ended);
    }

    /// As if take `id` had ended here.
    #[cfg(test)]
    pub(super) fn settled(&mut self, id: &str) {
        self.saved.takes.get_mut(id).unwrap().over = Some(now_secs());
    }

    #[cfg(test)]
    pub(super) fn looking(&self) -> bool {
        !self.busy.is_empty()
    }

    pub(super) fn release(&mut self, id: &str) {
        self.busy.remove(id);
    }

    /// Everything may be tried again now.
    pub(super) fn resume(&mut self) {
        self.tried.clear();
    }

    /// Set why take `id`'s last commit isn't on the remote, which `moved` says is one set since that
    /// commit went: what to log when that changed.
    fn because(&mut self, id: &str, why: Option<&str>, moved: bool) -> Option<Value> {
        let t = self.saved.takes.get_mut(id)?;
        let was = std::mem::replace(&mut t.moved, moved);
        if t.why.as_deref() == why {
            if was != moved {
                self.keep();
            }
            return None;
        }
        t.why = why.map(str::to_string);
        let said = json!({"kind": "work.not_saved", "name": t.name, "project": t.project,
                          "task": t.task, "why": why});
        self.keep();
        why.is_some().then_some(said)
    }

    /// The owner is to be asked whether work may go to `remote`, unless they were: what to log.
    pub(super) fn ask(&mut self, project: &str, remote: &str) -> Option<Value> {
        if self.saved.asks.get(project).is_some_and(|r| r == remote) {
            return None;
        }
        self.saved.asks.insert(project.into(), remote.into());
        self.keep();
        Some(json!({"kind": "work.ask_public", "project": project, "remote": remote}))
    }

    /// Whether the owner said no to `remote`.
    fn refused(&self, project: &str, remote: &str) -> bool {
        (self.saved.noes.get(project)).is_some_and(|all| all.contains(remote))
    }

    /// Whether `project`'s owner said no to the remote its work goes to now.
    fn declined(&self, project: &str) -> bool {
        (self.saved.goes.get(project)).is_some_and(|r| self.refused(project, r))
    }

    /// Work is to go to `remote` now. A question about another is over, and what that held up is
    /// looked at again.
    pub(super) fn goes_to(&mut self, project: &str, remote: &str) {
        if self.saved.goes.get(project).is_some_and(|r| r == remote) {
            return;
        }
        self.saved.goes.insert(project.into(), remote.into());
        self.changed(project);
    }

    /// `project`'s remote isn't the one it was: what was asked about that one is over.
    fn changed(&mut self, project: &str) {
        self.saved.asks.remove(project);
        let takes = &self.saved.takes;
        (self.tried).retain(|id, _| takes.get(id).is_none_or(|t| t.project != project));
        self.keep();
    }

    /// The project has no remote to go to now.
    fn goes_nowhere(&mut self, project: &str) {
        if self.saved.goes.remove(project).is_some() {
            self.changed(project);
        }
    }

    /// What the app shows of `project`: whether its owner is asked about the remote its work goes to
    /// now, said no to it, or said yes though anyone may read it, or their work is saved there with
    /// no question, and each task whose last commit isn't on the remote.
    pub(super) fn shown(&self, project: &str, public: Option<String>) -> Value {
        let ask = self.saved.asks.get(project);
        let goes = self.saved.goes.get(project);
        let not_saved: Vec<Value> = (self.saved.takes.values())
            .filter(|t| t.project == project)
            .filter_map(|t| Some(json!({"task": t.task, "name": t.name, "why": t.why.as_ref()?})))
            .collect();
        json!({
            "ask": ask,
            "refused": goes.filter(|r| self.refused(project, r)),
            "saved": goes.filter(|r| {
                let went = self.saved.went.get(project) == Some(*r);
                went && ask.is_none() && !self.refused(project, r) && public.as_ref() != Some(*r)
            }),
            "public": public.filter(|r| goes == Some(r)),
            "not_saved": not_saved,
        })
    }

    /// Whether `allow` answers something about `remote`: what the owner of `project` was asked or
    /// said. A yes is only to the one work goes to now, and a no may be to that one unasked.
    fn asked(&self, project: &str, remote: &str, public: Option<&str>, allow: bool) -> bool {
        let ask = self.saved.asks.get(project);
        let goes = self.saved.goes.get(project);
        let there = goes.is_some_and(|r| r == remote);
        if allow && !there {
            return false;
        }
        there && !allow
            || ask.is_some_and(|r| r == remote)
            || self.refused(project, remote)
            || public == Some(remote)
    }
}

/// [`Wip`] over this node's folder, giving up once `give_up` says yes.
fn wip(
    shared: &Arc<Shared>,
    give_up: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<Wip, String> {
    let (open, dir) = {
        let s = shared.lock();
        (s.backup.open, s.dir().to_path_buf())
    };
    let w = open(&dir, &shared.path).map_err(|e| format!("couldn't open the node's work: {e}"))?;
    Ok(w.until(give_up))
}

fn real(folder: &str) -> PathBuf {
    std::fs::canonicalize(folder).unwrap_or_else(|_| folder.into())
}

/// Read where the projects are whose folder the app named since, before an agent starts there.
fn pin(shared: &Arc<Shared>) {
    let new: Vec<(String, String)> = {
        let mut s = shared.lock();
        let b = &mut s.backup;
        let new: Vec<_> = (b.saved.folders.iter())
            .filter(|(p, f)| b.saved.repos.get(*p).is_none_or(|r| r.folder != **f))
            .filter(|(p, _)| !b.read.contains(*p))
            .map(|(p, f)| (p.clone(), f.clone()))
            .collect();
        b.read.extend(new.iter().map(|(p, _)| p.clone()));
        new
    };
    for (project, folder) in new {
        // One with nowhere to push to yet is read when an agent first has work there.
        let until = Instant::now() + shared.lock().backup.call;
        let brief = || wip(shared, move || Instant::now() >= until);
        let read = brief().and_then(|w| w.project(Path::new(&folder)));
        let Ok((git_dir, Ok(Some(remote)))) = read else {
            continue;
        };
        let agents: Vec<(bool, String)> = {
            let s = shared.lock();
            let here = |p: &str| s.follow.room_or_held(p).unwrap_or(p) == project;
            let all = s.agents.saved();
            all.map(|a| (here(&a.project), a.folder.clone())).collect()
        };
        let mut folders: Vec<&String> = agents.iter().map(|(_, f)| f).collect();
        folders.sort();
        folders.dedup();
        // One of another project's, in a worktree of the same repository, could write them too.
        let same = |f: &str| {
            let own = brief().and_then(|w| w.project(Path::new(f)));
            own.is_ok_and(|(d, _)| d == git_dir)
        };
        let been = agents.iter().any(|(here, _)| *here)
            || (folders.iter()).any(|f| real(f).starts_with(real(&folder)) || same(f))
            // With no time to look at them all, one may have been.
            || Instant::now() >= until;
        let mut s = shared.lock();
        let repo = Repo {
            folder,
            git_dir,
            remote,
            unsure: been || s.backup.saved.lost,
        };
        s.backup.saved.repos.insert(project, repo);
        s.backup.keep();
    }
}

/// Where `project`'s work goes, and whether its owner must say so first because an agent may have
/// set the remote.
fn repo(shared: &Shared, wip: &Wip, project: &str) -> Result<(Repo, bool), &'static str> {
    let (folder, first) = {
        let s = shared.lock();
        let b = &s.backup.saved;
        let folder = b.folders.get(project).cloned().ok_or(NO_FOLDER)?;
        (folder, b.repos.get(project).cloned())
    };
    let (git_dir, remote) = wip.project(Path::new(&folder)).map_err(|_| NO_REPO)?;
    let now = Repo {
        folder,
        git_dir,
        remote: remote.map_err(|_| UNSAID)?.ok_or(NO_REMOTE)?,
        unsure: true,
    };
    let sure = match first {
        Some(f) if f.folder == now.folder && f.git_dir != now.git_dir => return Err(MOVED),
        Some(f) if f.folder == now.folder => !f.unsure && f.remote == now.remote,
        // Not read before an agent was there, in the folder the app names now.
        _ => {
            let mut s = shared.lock();
            s.backup.saved.repos.insert(project.into(), now.clone());
            s.backup.save().map_err(|_| FAILED)?;
            false
        }
    };
    let ask = !sure && wip.public(project).as_deref() != Some(now.remote.as_str());
    Ok((now, ask))
}

/// Take `id` is told to its agent: note what its checkout holds, and what an earlier agent left on
/// the task's branch, as the agent is told of it.
pub(super) fn begin(shared: &Arc<Shared>, by: &Agent, take: &Working) -> Value {
    // The project as the server names it, which `by` may not.
    let (id, task, project) = (&*take.id, &*take.task, &*take.project);
    let known = {
        let s = shared.lock();
        s.backup.saved.takes.get(id).cloned()
    };
    // Asked again: the same answer, so long as what it names is still there.
    if let Some(t) = known {
        let gone = t.bundle.as_ref().is_some_and(|b| !b.exists());
        if t.looked && !gone {
            return told_of(task, t.earlier.as_deref(), t.bundle.as_deref());
        }
    }
    let until = Instant::now() + CALL;
    let give_up = {
        let (shared, id) = (shared.clone(), id.to_string());
        move || {
            let s = shared.lock();
            Instant::now() >= until || s.stopped() || !s.work.holds(&id)
        }
    };
    let Ok(wip) = wip(shared, give_up) else {
        return unknown();
    };
    let folder = Path::new(&by.folder);
    let (mark, base) = (wip.mark(folder), wip.head(folder).ok());
    {
        let mut s = shared.lock();
        let t = (s.backup.saved.takes.entry(id.into())).or_insert_with(|| Take {
            project: project.into(),
            task: task.into(),
            name: by.name.clone(),
            folder: by.folder.clone(),
            at: now_secs(),
            base,
            mark,
            looked: false,
            earlier: None,
            bundle: None,
            sent: None,
            sent_to: None,
            tip: None,
            unheard: None,
            unsaved: Vec::new(),
            why: None,
            moved: false,
            over: None,
        });
        t.bundle = None;
        s.backup.keep();
    }
    let found = (|| {
        let (repo, ask) = match repo(shared, &wip, project) {
            Ok(r) => r,
            // Nothing was ever pushed from a project with nowhere to push to.
            Err(NO_REMOTE) => return Ok(None),
            Err(why) => return Err(why.to_string()),
        };
        if ask {
            return Err("the remote changed".to_string());
        }
        let first = {
            let s = shared.lock();
            let t = &s.backup.saved.takes[id];
            t.sent.is_none().then(|| t.base.clone())
        };
        let dir = std::env::temp_dir().join(format!("yoke-earlier-{}", ulid::Ulid::new()));
        std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let work = wip::Work {
            project,
            task,
            folder,
            commit: "",
            late: false,
            git_dir: &repo.git_dir,
            remote: &repo.remote,
            last: None,
            unheard: None,
        };
        let base = first.flatten();
        let found = wip.earlier(&work, base.as_deref(), &dir.join("work.bundle"));
        if !matches!(&found, Ok(Some(e)) if e.bundle.is_some()) {
            let _ = std::fs::remove_dir_all(&dir);
        }
        found
    })();
    match found {
        Ok(found) => {
            let (commit, bundle) = found.map(|e| (e.commit, e.bundle)).unzip();
            let bundle = bundle.flatten();
            let mut s = shared.lock();
            if let Some(t) = s.backup.saved.takes.get_mut(id) {
                (t.looked, t.earlier, t.bundle) = (true, commit.clone(), bundle.clone());
            }
            s.backup.keep();
            told_of(task, commit.as_deref(), bundle.as_deref())
        }
        Err(e) => {
            log(task, &e);
            unknown()
        }
    }
}

fn unknown() -> Value {
    json!({"note": "Whether an earlier agent left work on this task couldn't be read. Look for its branch before you start over."})
}

/// The earlier work, as its next agent is told to start from it.
fn told_of(task: &str, commit: Option<&str>, bundle: Option<&Path>) -> Value {
    let (Some(commit), Some(branch)) = (commit, wip::branch(task)) else {
        return Value::Null;
    };
    match bundle {
        None => json!({"branch": branch, "commit": commit,
            "note": "An earlier agent's committed work on this task is already in your checkout. Go on from it."}),
        Some(b) => {
            json!({"branch": branch, "commit": commit, "bundle": b, "ref": wip::earlier_ref(task),
            "note": "An earlier agent worked on this task. Start from its committed work: run git fetch with this bundle and ref, then git checkout --detach FETCH_HEAD, and commit on top of it. Don't start over."})
        }
    }
}

/// What went wrong, for the node's own log.
fn log(task: &str, e: &str) {
    eprintln!(
        "yoked: saving work on {task}: {}",
        crate::secrets::redact(e)
    );
}

/// Whether another of the node's agents may run in the checkout that holds `folder`, that of take
/// `id`, whether or not it has a task. None once this Mac has the task no longer.
///
/// Once `id`'s own agent has ended, one that ended with its task still this Mac's counts too. When
/// one of them is out, what was committed there goes to the other's task.
///
/// Another's folder that git can't read soon is taken for a checkout of its own: git just read this
/// one.
fn shares(shared: &Shared, wip: &Wip, id: &str, folder: &str) -> Option<bool> {
    let (others, brief): (Vec<String>, _) = {
        let s = shared.lock();
        let working = s.work.at_work();
        let own = working.iter().find(|w| w.id == id)?;
        let live = s.agents.live();
        let ended = !live.iter().any(|a| a.id == own.agent.id);
        let too = working.iter().filter(|_| ended).map(|w| &w.agent);
        let others = (live.into_iter().chain(too))
            .filter(|a| a.id != own.agent.id)
            .map(|a| a.folder.clone())
            .collect();
        (others, s.backup.call / 4)
    };
    if others.is_empty() {
        return Some(false);
    }
    let mine = wip.checkout(Path::new(folder));
    let wip = wip.by(Instant::now() + brief);
    let read = |f: &String| wip.checkout(Path::new(f));
    // one-shot: one bounded read of each other agent's folder, joined before this goes on.
    let theirs: Vec<Result<PathBuf, String>> = std::thread::scope(|s| {
        let all: Vec<_> = others.iter().map(|f| s.spawn(move || read(f))).collect();
        let done = |t: std::thread::ScopedJoinHandle<_>| t.join().unwrap_or(Err(String::new()));
        all.into_iter().map(done).collect()
    });
    let same = (others.iter().zip(theirs)).any(|(f, theirs)| match (&mine, theirs) {
        (Ok(mine), Ok(other)) => *mine == other,
        // Git can't tell of one of them.
        _ => real(f).starts_with(real(folder)),
    });
    Some(same)
}

/// Look at take `id` once: push the first of its agent's commits that is new, or that didn't go
/// before and was last tried before `since`. Ended at `until`. Whether another may go now.
fn look(shared: &Arc<Shared>, id: &str, since: Option<Instant>, until: Option<Instant>) -> bool {
    let (take, tried) = {
        let s = shared.lock();
        let Some(t) = s.backup.saved.takes.get(id).cloned() else {
            return false;
        };
        (t, s.backup.tried.get(id).cloned().unwrap_or_default())
    };
    let waited = |c: &String| {
        let at = tried.get(c);
        at.is_none_or(|at| since.is_some_and(|since| *at < since))
    };
    // The remote of the push that is under way.
    let pushing = Arc::new(std::sync::Mutex::new(None::<String>));
    let stop = {
        let (shared, id, project) = (shared.clone(), id.to_string(), take.project.clone());
        let pushing = pushing.clone();
        move || {
            let s = shared.lock();
            until.is_some_and(|u| Instant::now() >= u)
                || s.stopped()
                || !s.work.holds(&id)
                || (pushing.lock().unwrap().as_ref()).is_some_and(|r| s.backup.refused(&project, r))
        }
    };
    let Ok(wip) = wip(shared, stop) else {
        return false;
    };
    let say = |why: Option<&str>| {
        let mut s = shared.lock();
        if let Some(said) = s.backup.because(id, why, false) {
            let _ = s.record(said);
        }
    };
    let late = || until.is_some_and(|u| Instant::now() >= u);
    let folder = Path::new(&take.folder);
    let unsaved = |all: Vec<String>| {
        let mut s = shared.lock();
        match s.backup.saved.takes.get_mut(id) {
            Some(t) if t.unsaved != all => t.unsaved = all,
            _ => return,
        }
        s.backup.keep();
    };
    let Ok(pending) = take.news(shared, &wip) else {
        let had = take.base.is_some() || take.sent.is_some();
        let nothing = !had && wip.bare_of_commits(folder);
        let ended = {
            let s = shared.lock();
            s.stopped() || !s.work.holds(id)
        };
        if late() || until.is_some() && shared.lock().stopped() {
            ran_out(shared, id);
        } else if !nothing && !ended {
            // Whatever it holds is looked at as soon as it reads again.
            shared.lock().backup.tried.remove(id);
            unsaved(Vec::new());
            say(Some(UNREAD));
        }
        return false;
    };
    unsaved(pending.all());
    let rest = pending.rest();
    let wip::Made { commits, all, .. } = pending.0;
    let saved = commits.is_empty();
    if saved && !take.moved {
        say(rest);
    }
    // With all of it saved, only whether the remote is still the one it went to is looked at.
    let next = if saved {
        take.sent.clone().filter(waited)
    } else {
        commits.into_iter().find(waited)
    };
    let Some(head) = next else {
        return false;
    };
    if !saved {
        match shares(shared, &wip, id, &take.folder) {
            Some(false) => {}
            Some(true) => {
                say(Some(SHARED));
                return false;
            }
            // Its hold ended meanwhile, and what is said of it by then stands.
            None => return false,
        }
    }
    {
        let mut s = shared.lock();
        let tried = s.backup.tried.entry(id.into()).or_default();
        tried.insert(head.clone(), Instant::now());
    }
    let (repo, changed) = match repo(shared, &wip, &take.project) {
        Ok(r) => r,
        Err(_) if !saved && late() => {
            ran_out(shared, id);
            return false;
        }
        Err(why) => {
            if [NO_REMOTE, UNSAID].contains(&why) {
                // Looked for again at the next look: nothing is contacted for that.
                let b = &mut shared.lock().backup;
                if why == NO_REMOTE {
                    b.goes_nowhere(&take.project);
                }
                b.tried.remove(id);
            }
            // A read ended because the task or everything was says nothing of the project.
            let ended = {
                let mut s = shared.lock();
                if s.stopped() {
                    s.backup.tried.remove(id);
                    let no = s.backup.declined(&take.project);
                    Some(if no { REFUSED } else { STOPPED })
                } else {
                    let held = s.work.holds(id);
                    (!held).then(|| ended(&s, id))
                }
            };
            say((!saved).then(|| ended.unwrap_or(why)).or(rest));
            return false;
        }
    };
    if !saved && wip.project(folder).is_ok_and(|(d, _)| d != repo.git_dir) {
        say(Some(OUTSIDE));
        return false;
    }
    let refused = {
        let b = &mut shared.lock().backup;
        b.goes_to(&take.project, &repo.remote);
        // This one is being tried now, whatever else that has looked at again.
        let tried = b.tried.entry(id.into()).or_default();
        tried.insert(head.clone(), Instant::now());
        b.refused(&take.project, &repo.remote)
    };
    let there = take.sent_to.as_deref() == Some(&*repo.remote);
    if saved && there {
        say(rest);
        return false;
    }
    if refused {
        let mut s = shared.lock();
        if let Some(said) = s.backup.because(id, Some(REFUSED), saved) {
            let _ = s.record(said);
        }
        return false;
    }
    let unreached = std::cell::Cell::new(false);
    let seen = shared.lock().backup.seen;
    let who = |remote: &str| {
        // An agent may have set it, so it hears nothing from this Mac before the owner's yes.
        if changed {
            return Visibility::Unknown;
        }
        let who = seen(&wip, remote);
        // Not knowing for want of a network is no reason to ask the owner.
        if who == Visibility::Unknown && !wip.reaches(remote) {
            unreached.set(true);
        }
        who
    };
    let work = wip::Work {
        project: &take.project,
        task: &take.task,
        folder,
        commit: &head,
        late: !saved && take.late(&wip, &all, &head),
        git_dir: &repo.git_dir,
        remote: &repo.remote,
        last: match &take.sent {
            Some(_) => take.tip.as_deref().filter(|_| there),
            None => take.earlier.as_deref(),
        },
        unheard: (take.unheard.as_ref())
            .filter(|u| u.remote == repo.remote)
            .map(|u| &*u.tip),
    };
    let unwanted = std::cell::Cell::new(false);
    let holds = |commit: &str, tip: &str, landed: bool| {
        // Its agent may have replaced it since it was read, or built on it.
        let under = |c: &String| *c == head || wip.within(folder, &head, c) == Some(true);
        if !saved {
            let now = take.pending(&wip);
            if now.is_err() {
                // Whether it is still wanted isn't known, so it is looked at again at once.
                shared.lock().backup.tried.remove(id);
            }
            if !now.is_ok_and(|p| p.0.commits.iter().any(under)) {
                unwanted.set(true);
                return false;
            }
        }
        let mut s = shared.lock();
        let may =
            !s.stopped() && s.work.holds(id) && !s.backup.refused(&take.project, &repo.remote);
        if let Some(t) = s.backup.saved.takes.get_mut(id).filter(|_| may) {
            let next = Unheard {
                remote: repo.remote.clone(),
                commit: commit.into(),
                tip: tip.into(),
            };
            let before = t.unheard.replace(next);
            if let Some(u) = before.filter(|_| landed) {
                (t.sent, t.sent_to, t.tip) = (Some(u.commit), Some(u.remote), Some(u.tip));
            }
            s.backup.keep();
        }
        *pushing.lock().unwrap() = may.then(|| repo.remote.clone());
        may
    };
    let done = match wip.push(&work, &who, &holds) {
        Ok(Pushed::Commit(commit)) => Ok((commit.clone(), commit)),
        Ok(Pushed::Joined { commit, tip }) => Ok((commit, tip)),
        other => Err(other),
    };
    *pushing.lock().unwrap() = None;
    // What else has to do with it, read before the lock.
    let (mut more, mut landed) = (Vec::new(), Vec::new());
    if let Ok((commit, tip)) = &done {
        let mut now = take.clone();
        (now.sent, now.tip) = (Some(commit.clone()), Some(tip.clone()));
        more = now.news(shared, &wip).map(|p| p.all()).unwrap_or_default();
        landed = rows_of(shared, &take);
        let repo = wip.repo(&take.project);
        let on = |c: &String| wip.within(&repo, c, tip) == Some(true);
        landed.retain(|(_, all)| all.iter().all(on));
    }
    let mut next_may = false;
    let mut s = shared.lock();
    let why = match done {
        Ok((commit, tip)) => {
            for (id, _) in landed {
                s.backup.saved.takes.remove(&id);
            }
            let Some(t) = s.backup.saved.takes.get_mut(id) else {
                return false;
            };
            t.sent = Some(commit.clone());
            (t.sent_to, t.tip) = (Some(repo.remote.clone()), Some(tip));
            t.unheard = None;
            // What is left is looked at now, but one that itself didn't go waits, and is why.
            let clear = more.is_empty() || t.why.as_deref() != Some(FAILED);
            if clear {
                t.why = None;
            }
            t.unsaved = more;
            if clear {
                s.backup.tried.remove(id);
            }
            // It went with no answer: the remote is private after all.
            s.backup.saved.asks.remove(&take.project);
            (s.backup.saved.went).insert(take.project.clone(), repo.remote.clone());
            s.backup.keep();
            let _ = s.record(
                json!({"kind": "work.saved", "name": take.name, "project": take.project,
                "task": take.task, "branch": wip::branch(&take.task), "commit": commit}),
            );
            return true;
        }
        Err(Ok(Pushed::Nothing)) => None,
        _ if s.stopped() => {
            // Tried again as soon as everything is resumed.
            s.backup.tried.remove(id);
            let no = s.backup.refused(&take.project, &repo.remote);
            Some(if no { REFUSED } else { STOPPED })
        }
        Err(Ok(Pushed::Ask)) if unreached.get() => Some(UNREACHED),
        // They answered since the push looked.
        Err(Ok(Pushed::Ask)) if s.backup.refused(&take.project, &repo.remote) => Some(REFUSED),
        Err(Ok(Pushed::Ask)) if wip.public(&take.project).as_ref() == Some(&repo.remote) => {
            s.backup.tried.remove(id);
            drop(s);
            return look(shared, id, since, until);
        }
        Err(Ok(Pushed::Ask)) => {
            if let Some(said) = s.backup.ask(&take.project, &repo.remote) {
                let _ = s.record(said);
            }
            Some(ASKED)
        }
        Err(Ok(Pushed::Partial)) => Some(PARTIAL),
        Err(Ok(Pushed::Borrows)) => Some(BORROWS),
        Err(Ok(Pushed::Sha256)) => Some(SHA256),
        Err(Ok(Pushed::Behind)) => Some(BEHIND),
        Err(Ok(Pushed::Lost)) if unwanted.get() && s.work.holds(id) => return true,
        Err(Ok(Pushed::Lost)) if s.backup.refused(&take.project, &repo.remote) => Some(REFUSED),
        Err(Ok(Pushed::Lost)) => Some(ended(&s, id)),
        Err(Ok(Pushed::Commit(_) | Pushed::Joined { .. })) => unreachable!(),
        Err(Err(_)) if s.backup.refused(&take.project, &repo.remote) => Some(REFUSED),
        Err(Err(e)) => {
            log(&take.task, &e);
            // The remote may refuse this one alone.
            next_may = s.work.holds(id);
            Some(if next_may { FAILED } else { ended(&s, id) })
        }
    };
    // What isn't saved comes before what became of the remote since.
    let (why, moved) = match rest {
        Some(rest) if saved => (Some(rest), false),
        _ => (why, saved),
    };
    if let Some(said) = s.backup.because(id, why, moved) {
        let _ = s.record(said);
    }
    next_may
}

/// The takes of the same task that ended with commits not seen to be saved, and those commits.
fn rows_of(shared: &Shared, take: &Take) -> Vec<(String, Vec<String>)> {
    let s = shared.lock();
    (s.backup.saved.takes.iter())
        .filter(|(_, t)| t.over.is_some() && t.project == take.project && t.task == take.task)
        .filter(|(_, t)| !t.unsaved.is_empty())
        .map(|(id, t)| (id.clone(), t.unsaved.clone()))
        .collect()
}

/// `by` says `task` is done: its last commit goes first, while the task is still this Mac's. It is
/// given up after [`CALL`], and then shown as not saved.
pub(super) fn last(shared: &Arc<Shared>, by: &Agent, task: &str) {
    let Some(id) = shared.lock().work.holding(&by.id, task) else {
        return;
    };
    let until = Instant::now() + shared.lock().backup.call;
    loop {
        let mut s = shared.lock();
        if !s.work.holds(&id) {
            return;
        }
        if s.stopped() {
            drop(s);
            return ran_out(shared, &id);
        }
        if s.backup.busy.insert(id.clone()) {
            break;
        }
        if Instant::now() >= until {
            drop(s);
            return ran_out(shared, &id);
        }
        drop(s);
        std::thread::sleep(POLL);
    }
    let _free = Free(shared.clone(), id.clone());
    let now = Some(Instant::now());
    while look(shared, &id, now, Some(until)) {}
}

/// Why nothing more of take `id` goes, once this Mac has the task no longer.
fn ended(s: &super::server::Server, id: &str) -> &'static str {
    if s.work.finished(id) {
        FINISHED
    } else {
        ENDED
    }
}

/// Why what is unsaved isn't saved, once there is no time to try it: `why` where that stands,
/// whatever is tried.
fn out_of_time<'a>(
    unsaved: &Result<Vec<String>, String>,
    why: Option<&'a str>,
    refused: bool,
    stopped: bool,
) -> Option<&'a str> {
    let read = match unsaved {
        Ok(all) if all.is_empty() => return None,
        all => all.is_ok(),
    };
    let over =
        |w: &str| PASSING.contains(&w) || [REFUSED, ELSEWHERE].contains(&w) || w == UNREAD && read;
    let else_ = match (refused, stopped) {
        (true, _) => REFUSED,
        (_, true) => STOPPED,
        _ => FAILED,
    };
    Some(why.filter(|w| !over(w)).unwrap_or(else_))
}

/// Take `id` is finished with no last look at it: say so, unless all of it is saved. Read while its
/// agent waits, before it can go on to another task.
fn ran_out(shared: &Arc<Shared>, id: &str) {
    loop {
        let Some(take) = shared.lock().backup.saved.takes.get(id).cloned() else {
            return;
        };
        let now = take.unsaved_now(shared);
        let elsewhere = now.as_ref().is_ok_and(Pending::only_elsewhere);
        let all = now.map(|p| p.all());
        let mut s = shared.lock();
        // What is said once the hold ended stands.
        if !s.work.holds(id) {
            return;
        }
        let stopped = s.stopped();
        let goes = s.backup.saved.goes.get(&take.project).cloned();
        let refused = goes.is_some_and(|r| s.backup.refused(&take.project, &r));
        let Some(t) = s.backup.saved.takes.get_mut(id) else {
            return;
        };
        // A push landed or was refused meanwhile.
        if t.sent != take.sent || t.why != take.why {
            continue;
        }
        let why = if elsewhere {
            Some(ELSEWHERE)
        } else {
            out_of_time(&all, take.why.as_deref(), refused, stopped)
        };
        t.unsaved = all.unwrap_or_default();
        if let Some(said) = s.backup.because(id, why, false) {
            let _ = s.record(said);
        }
        return s.backup.keep();
    }
}

/// A take being looked at, until this is dropped.
struct Free(Arc<Shared>, String);

impl Drop for Free {
    fn drop(&mut self) {
        self.0.lock().backup.release(&self.1);
    }
}

/// How long an answer waits to read the project's remote, before the prompt and after it: with the
/// prompt's own time, less than the app waits for the answer.
const ANSWER: Duration = Duration::from_secs(4);

/// Note the remote `project`'s work goes to now, read within `limit`. Whether there is one.
fn goes_now(shared: &Arc<Shared>, project: &str, limit: Duration) -> bool {
    let until = Instant::now() + limit;
    let folder = shared.lock().backup.saved.folders.get(project).cloned();
    let read = folder.and_then(|f| {
        let wip = wip(shared, move || Instant::now() >= until).ok()?;
        wip.project(Path::new(&f)).ok()?.1.ok()
    });
    let b = &mut shared.lock().backup;
    match &read {
        Some(Some(remote)) => b.goes_to(project, remote),
        Some(None) => b.goes_nowhere(project),
        None => {}
    }
    matches!(read, Some(Some(_)))
}

/// Settle the takes this Mac no longer has: one with nothing left to save is forgotten, and one
/// whose last commit didn't go says so.
/// A row of commits a remote may have since is looked at again when it was last before `since`.
fn settle(shared: &Arc<Shared>, since: Option<Instant>) {
    let over: Vec<(String, Take, bool)> = {
        let s = shared.lock();
        let working = s.work.at_work();
        (s.backup.saved.takes.iter())
            .filter(|(id, _)| !working.iter().any(|w| w.id == **id))
            .filter(|(id, _)| !s.backup.busy.contains(*id))
            .map(|(id, t)| (id.clone(), t.clone(), s.work.finished(id)))
            .collect()
    };
    let old = now_secs().saturating_sub(IDS_KEPT_DAYS * 86_400);
    for (id, t, finished) in over {
        // An owner's no is to the remote the project has now, which no look may have read yet.
        let limit = shared.lock().backup.call;
        let there = t.over.is_none() && goes_now(shared, &t.project, limit);
        let until = Instant::now() + shared.lock().backup.call;
        // What was finished had its last push before the server heard, and its agent may since have
        // gone on to another task in the same folder.
        let now = (t.over.is_none() && !finished).then(|| {
            let new = |w: Wip| t.news(shared, &w).map(|p| (p.only_elsewhere(), p.all()));
            (wip(shared, move || Instant::now() >= until).and_then(new)).ok()
        });
        let any = matches!(&now, Some(Some((_, all))) if !all.is_empty());
        // Its agent has committed on top since the row said whose commits they were.
        let own = matches!(&now, Some(Some((false, _)))) && t.why.as_deref() == Some(ELSEWHERE);
        // Its agent dropped what a row was about.
        let nothing = matches!(&now, Some(Some((_, all))) if all.is_empty()) && !t.moved;
        let again = t.over.is_some() && t.why.as_deref() == Some(ELSEWHERE) && {
            let mut s = shared.lock();
            let tried = s.backup.tried.entry(id.clone()).or_default();
            let last = tried.get(ELSEWHERE).copied();
            let due = last.is_none_or(|at| since.is_some_and(|since| at < since));
            if due {
                tried.insert(ELSEWHERE.into(), Instant::now());
            }
            due
        };
        let nothing = nothing || again && t.has_gone(shared, until);
        // It isn't tried again now, whatever is answered or resumed.
        let passing = t.why.as_deref().is_some_and(|w| PASSING.contains(&w));
        let gave_up = t.over.is_none() && !t.moved && !nothing && passing;
        // A yes came while its finish was on the way, or its folder can't be read: what the last look
        // found is all there is to go by.
        let blind = t.over.is_none() && !matches!(now, Some(Some(_)));
        let known = blind && t.why.is_none() && !t.unsaved.is_empty();
        let left = known || any && (t.why.is_none() || t.moved || own);
        let mut s = shared.lock();
        // Its owner answered meanwhile: it is settled as it is now at the next look.
        let same = |n: &Take| n.why == t.why && n.moved == t.moved;
        if !s.backup.saved.takes.get(&id).is_some_and(same) {
            continue;
        }
        if let (Some(Some((_, all))), Some(t)) = (now, s.backup.saved.takes.get_mut(&id)) {
            t.unsaved = all;
        }
        // What the owner chose not to save is no news to them, so long as that is where it would go.
        let no = (there || t.over.is_some()) && s.backup.declined(&t.project);
        let refused = t.why.as_deref() == Some(REFUSED);
        let left = left || gave_up || refused && !no && !nothing && !t.moved;
        if left && !no {
            let why = ended(&s, &id);
            if let Some(said) = s.backup.because(&id, Some(why), false) {
                let _ = s.record(said);
            }
        }
        if let Some(dir) = t.bundle.as_ref().and_then(|b| b.parent()) {
            let _ = std::fs::remove_dir_all(dir);
        }
        let b = &mut s.backup;
        let unclear = [ELSEWHERE, UNREAD].map(Some).contains(&t.why.as_deref());
        let chosen = no && (left || refused || unclear);
        let saved = !left && (t.moved || t.why.is_none());
        if t.over.is_some_and(|at| at < old) || nothing || chosen || saved {
            b.saved.takes.remove(&id);
            b.tried.remove(&id);
            b.keep();
        } else if let Some(t) = b.saved.takes.get_mut(&id).filter(|t| t.over.is_none()) {
            (t.over, t.bundle) = (Some(now_secs()), None);
            b.keep();
        }
    }
}

/// Save agents' work for as long as the node runs.
pub fn backup_loop(shared: &Arc<Shared>, every: Every, quit: &AtomicBool) {
    while !quit.load(Ordering::SeqCst) {
        let stopped = shared.lock().stopped();
        if !stopped {
            round(shared, every);
        }
        let next = Instant::now() + every.look;
        while Instant::now() < next && !quit.load(Ordering::SeqCst) {
            std::thread::sleep(POLL.min(every.look));
        }
    }
}

fn round(shared: &Arc<Shared>, every: Every) {
    pin(shared);
    settle(shared, Instant::now().checked_sub(every.again));
    let working = shared.lock().work.at_work();
    for w in working {
        let free = {
            let mut s = shared.lock();
            if s.backup.telling.contains(&w.agent.id) || !s.backup.busy.insert(w.id.clone()) {
                continue;
            }
            // One whose agent was told before the node could note its take: all it made since it asked goes.
            (s.backup.saved.takes.entry(w.id.clone())).or_insert_with(|| Take {
                project: w.project,
                task: w.task,
                name: w.agent.name,
                folder: w.agent.folder,
                at: w.at,
                base: None,
                mark: None,
                looked: false,
                earlier: None,
                bundle: None,
                sent: None,
                sent_to: None,
                tip: None,
                unheard: None,
                unsaved: Vec::new(),
                why: None,
                moved: false,
                over: None,
            });
            // Settled as if its hold had ended, which a late answer then renewed.
            if (s.backup.saved.takes.get_mut(&w.id)).is_some_and(|t| t.over.take().is_some()) {
                s.backup.tried.remove(&w.id);
                s.backup.keep();
            }
            Free(shared.clone(), w.id.clone())
        };
        let shared = shared.clone();
        // one-shot: one look at one agent's commits, so a slow push holds up no other's.
        std::thread::spawn(move || {
            let free = free;
            let since = Instant::now().checked_sub(every.again);
            while look(&shared, &free.1, since, None) {}
        });
    }
}

/// `work.public {project, remote, allow}`: the owner's answer to whether agents' work may go to a
/// remote anyone may read. A yes asks their Touch ID or password; a no, its undo, doesn't. What was
/// pushed stays there.
pub(super) fn answer(
    shared: &Arc<Shared>,
    params: &serde_json::Map<String, Value>,
) -> Result<String, String> {
    let text = |k: &str| params.get(k).and_then(Value::as_str).unwrap_or("");
    let (remote, allow) = (
        text("remote"),
        params.get("allow") == Some(&Value::Bool(true)),
    );
    let gone = "That git remote isn't the one this project's work would go to now.";
    let (project, folder) = {
        let s = shared.lock();
        let project = (s.follow.room_or_held(text("project"))).unwrap_or(text("project"));
        let folder = s.backup.saved.folders.get(project).cloned();
        (project.to_string(), folder.unwrap_or_default())
    };
    if allow {
        // The question may be about one that has changed since.
        goes_now(shared, &project, ANSWER);
    }
    let mut wip = wip(shared, || false)?;
    if !(shared.lock().backup).asked(&project, remote, wip.public(&project).as_deref(), allow) {
        return Err(gone.into());
    }
    if allow {
        shared.confirm.confirm(&reason(&folder, &project, remote))?;
        // The prompt can stay open a long time.
        goes_now(shared, &project, ANSWER);
    }
    let mut s = shared.lock();
    if !s
        .backup
        .asked(&project, remote, wip.public(&project).as_deref(), allow)
    {
        return Err(gone.into());
    }
    let kept = if allow {
        wip.allow_public(&project, remote)
    } else {
        wip.forbid_public(&project, remote)
    };
    kept.map_err(|e| format!("couldn't save the answer: {e}"))?;
    if allow {
        s.backup.saved.asks.remove(&project);
        if let Some(all) = s.backup.saved.noes.get_mut(&project) {
            all.remove(remote);
        }
    } else {
        let b = &mut s.backup.saved;
        b.asks.remove(&project);
        (b.noes.entry(project.clone()).or_default()).insert(remote.into());
    }
    s.backup.tried.clear();
    // While everything is stopped, no look comes to say what the answer changed.
    if s.backup
        .saved
        .goes
        .get(&project)
        .is_some_and(|r| r == remote)
    {
        let answered = [ASKED, REFUSED];
        let of = |t: &Take| {
            t.project == project
                && t.over.is_none()
                && t.why.as_deref().is_some_and(|w| answered.contains(&w))
        };
        let ids: Vec<String> = (s.backup.saved.takes.iter())
            .filter(|(_, t)| of(t))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            let moved = s.backup.saved.takes[&id].moved;
            let why = match allow {
                false => Some(REFUSED),
                // A yes comes too late for what this Mac no longer has.
                true if !s.work.holds(&id) => (!moved).then(|| ended(&s, &id)),
                true => s.stopped().then_some(STOPPED),
            };
            if let Some(said) = s.backup.because(&id, why, moved) {
                let _ = s.record(said);
            }
        }
    }
    (s.backup.save()).map_err(|e| format!("couldn't save the answer: {e}"))?;
    let _ = s.record(
        json!({"kind": "work.public", "project": project, "remote": remote, "allow": allow}),
    );
    Ok(String::new())
}

/// What the owner confirms, naming all a yes covers. Written out in plain letters, so no name can
/// pass for another.
fn reason(folder: &str, project: &str, remote: &str) -> String {
    let plain = |s: &str| s.escape_default().to_string();
    format!(
        "send what is committed in agents' folders, with any commits of yours it is built on, to {}, where anyone may be able to read it, from now on, for the project in {} ({})",
        plain(remote),
        plain(folder),
        plain(project)
    )
}

/// `work.backup {project}`: what the app shows of it.
pub(super) fn shown(s: &super::server::Server, project: &str) -> Value {
    let project = s.follow.room_or_held(project).unwrap_or(project);
    let public = Wip::open(s.dir(), "").ok().and_then(|w| w.public(project));
    s.backup.shown(project, public)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_yes_is_only_to_the_remote_work_goes_to_now() {
        let dir = tempfile::tempdir().unwrap();
        let mut b = Backup::open(dir.path()).unwrap();
        b.goes_to("p", "one");
        b.ask("p", "one");
        assert!(b.asked("p", "one", None, true));
        b.saved
            .noes
            .entry("p".into())
            .or_default()
            .insert("one".into());
        assert!(b.asked("p", "one", None, true), "a no can be taken back");
        // It changed, as it may while the prompt is open.
        b.goes_to("p", "two");
        assert!(!b.asked("p", "one", None, true));
        assert!(!b.asked("p", "one", Some("one"), true));
        assert!(b.asked("p", "one", Some("one"), false));
    }

    #[test]
    fn a_file_that_doesnt_read_stays_until_a_new_one_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(BACKUP_FILE);
        std::fs::write(&file, "{").unwrap();
        // As when the new one can't be saved, and the node starts again.
        for _ in 0..2 {
            assert!(Saved::read(dir.path()).unwrap().lost);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
        }
        assert!(Backup::open(dir.path()).unwrap().saved.lost);
        assert!(
            !Saved::read(tempfile::tempdir().unwrap().path())
                .unwrap()
                .lost
        );
        assert_ne!(std::fs::read_to_string(&file).unwrap(), "{");
    }

    #[test]
    fn how_often_a_commit_is_tried_again_is_a_setting() {
        let again = |json| Every::new(&serde_json::from_str(json).unwrap()).again;
        assert_eq!(again("{}"), Duration::from_secs(600));
        assert_eq!(again(r#"{"push_every_secs": 45}"#), Duration::from_secs(45));
    }

    #[test]
    fn a_reason_that_stands_is_kept_when_time_runs_out() {
        let some = Ok(vec!["c".to_string()]);
        let unread = Err("no".to_string());
        assert_eq!(
            out_of_time(&Ok(Vec::new()), Some(SHARED), true, false),
            None
        );
        assert_eq!(out_of_time(&some, None, false, true), Some(STOPPED));
        for (all, why, refused, said) in [
            (&some, None, false, FAILED),
            (&some, Some(ASKED), false, FAILED),
            (&some, Some(ASKED), true, REFUSED),
            (&some, Some(REFUSED), true, REFUSED),
            // They said yes since.
            (&some, Some(REFUSED), false, FAILED),
            (&some, Some(SHARED), false, SHARED),
            (&some, Some(BEHIND), false, BEHIND),
            (&some, Some(NO_REMOTE), true, NO_REMOTE),
            (&some, Some(UNSAID), false, FAILED),
            (&some, Some(UNREAD), false, FAILED),
            (&unread, Some(UNREAD), false, UNREAD),
            (&unread, None, false, FAILED),
        ] {
            assert_eq!(out_of_time(all, why, refused, false), Some(said), "{why:?}");
        }
    }

    #[test]
    fn no_two_projects_or_remotes_get_the_same_confirm() {
        let odd = [
            "a",
            "a\u{202e}",
            "a\n",
            "\u{430}",
            "a, where",
            "a (b)",
            "a\\n",
        ];
        let mut all = HashSet::new();
        for remote in odd {
            for folder in odd {
                for project in ["p", "q"] {
                    assert!(all.insert(reason(folder, project, remote)));
                }
            }
        }
        assert!(all.iter().all(|r| r.is_ascii() && !r.contains('\n')));
        // A push carries whatever is under the agent's commits.
        assert!(all.iter().all(|r| r.contains("any commits of yours")));
    }
}
