//! Once a day, on each Mac a project's agents run on: removes the build output of worktrees whose
//! work is finished, so a Mac running many agents doesn't fill its disk.
//!
//! What may go is decided on that Mac by `scripts/worktree-cleanup.py`, which the app carries and
//! sends: only `src-tauri/target` and `node_modules` that their own tools made, only in a clean
//! worktree with a merged PR and closed tasks that no process or ticket uses. Anything it can't
//! check is kept. It looks first and removes nothing; then each worktree it named is removed by a
//! run of its own that checks everything again, and Stop and Autonomy are read before and during
//! each one. The call itself is never cut off, which would leave a folder set aside and, on another
//! Mac, the run going: the script there is told to end, puts the folder back and says what had gone.
//!
//! It deletes, so it runs only while Autonomy lets high-risk work go without asking. A folder
//! goes whole; what its tool made can be built again, and the log says how. `build-cleanups.jsonl` has a line before each
//! removal and one for each run, with the disk's own free space before and after; without that log
//! nothing is removed. The Mac it ran on keeps its own list in `~/.yoke/build-cleanup.jsonl`.

use crate::bridge::KitchenBridge;
use crate::exec::Output;
use crate::quote::sh_quote;
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, TryLockError};
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

/// How often the app asks whether a Mac is due.
pub const EVERY: Duration = Duration::from_secs(600);
const DAY: i64 = 24 * 60 * 60;
/// A Mac that was asleep or couldn't be read is tried again sooner than one that was.
const RETRY: i64 = 6 * 60 * 60;
/// The look walks every candidate folder, so it can take minutes.
const LOOK: Duration = Duration::from_secs(20 * 60);
/// How long a Mac has to say which folders on it are the same one.
const PLACES: Duration = Duration::from_secs(60);
/// Long, because giving up kills the run and leaves a folder half removed.
const REMOVE: Duration = Duration::from_secs(60 * 60);
/// How soon a Mac that couldn't be told to end is told again.
const TELL_AGAIN: Duration = Duration::from_secs(5);
const LOG: &str = "build-cleanups.jsonl";
/// The only folders the script takes, as it names them.
const FOLDERS: [&str; 2] = ["src-tauri/target", "node_modules"];
const SCRIPT: &str = include_str!("../../scripts/worktree-cleanup.py");
/// The exit code for a Mac without a Python that runs. Apple's stand-in for one opens an install
/// window when the developer tools are missing, so it is never started then.
const NO_PYTHON: i32 = 43;

type Result<T> = std::result::Result<T, String>;

/// A project's folder as Yoke has it saved.
#[derive(Debug, Clone, PartialEq)]
pub struct Saved {
    pub project: String,
    pub host: String,
    pub folder: String,
    pub swarm: String,
    /// Whether its tasks are in bd. Otherwise nothing on its Mac says which work is finished.
    pub beads: bool,
}
impl Saved {
    fn place(&self) -> Place {
        (self.host.clone(), self.folder.clone())
    }
}

/// A folder whose agents' worktrees are looked at, on the Mac it is on.
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub project: String,
    pub host: String,
    pub folder: String,
    /// The swarm of each project in the folder, all of whose agents and tickets count. Empty is the
    /// folder's own.
    pub swarms: Vec<String>,
    /// The folders on that Mac of other projects whose tasks aren't in bd: their checkouts are left alone.
    pub elsewhere: Vec<String>,
    /// Those of projects that may be on that Mac but can't be asked about: theirs can't be checked.
    pub unsure: Vec<String>,
    /// Those of every other project there: a build folder in one can be a link into this one's.
    pub beside: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cleared {
    pub worktree: String,
    pub folder: String,
    /// How to have it back.
    pub undo: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Done,
    /// Stop, a stricter Autonomy or a quit ended it with work left.
    Stopped,
    Failed,
    /// Not looked at: a project whose tasks aren't in bd has the same folder, under another name.
    LeftOut,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub at: i64,
    pub project: String,
    pub host: String,
    pub folder: String,
    pub outcome: Outcome,
    pub cleared: Vec<Cleared>,
    /// The disk's free bytes around the removals, other programs' writes included.
    #[serde(default)]
    pub free_before: Option<u64>,
    #[serde(default)]
    pub free_after: Option<u64>,
    /// A worktree whose removal started and whose end nobody saw.
    #[serde(default)]
    pub unconfirmed: Option<String>,
    #[serde(default)]
    pub problem: Option<String>,
    /// A checkout was left alone, since a project whose tasks aren't in bd uses it.
    #[serde(default)]
    pub left_alone: bool,
    /// The other names, each a Mac and a path, that projects have this same folder saved under.
    #[serde(default)]
    pub also: Vec<(String, String)>,
    /// Those its own names are `alike`, which its Mac said are other folders.
    #[serde(default)]
    pub apart: Vec<(String, String)>,
}
impl Run {
    fn new(group: &Group, now: i64) -> Self {
        let t = &group.target;
        Run {
            at: now,
            project: t.project.clone(),
            host: t.host.clone(),
            folder: t.folder.clone(),
            outcome: Outcome::Done,
            cleared: Vec::new(),
            free_before: None,
            free_after: None,
            unconfirmed: None,
            problem: None,
            left_alone: false,
            also: group.also.clone(),
            apart: group.apart.clone(),
        }
    }
    fn places(&self) -> impl Iterator<Item = Place> + '_ {
        std::iter::once((&self.host, &self.folder))
            .chain(self.also.iter().map(|(host, folder)| (host, folder)))
            .map(|(host, folder)| (host.clone(), folder.clone()))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
enum Line {
    Removing {
        at: i64,
        project: String,
        host: String,
        folders: Vec<Cleared>,
        /// Names the file that ends it.
        #[serde(default)]
        id: String,
        /// The run it is part of, as it stands if nobody sees this end.
        #[serde(default)]
        run: Option<Run>,
    },
    /// The removal with that id is over, or was told to end.
    Ended {
        id: String,
    },
    Run(Run),
}

/// Why nothing is cleaned up right now.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Pause {
    Stopped,
    Autonomy,
    UnreadableAutonomy,
}

/// Stop first, then Autonomy: deleting is high-risk work.
pub fn pause(stopped: bool, dir: &Path) -> Option<Pause> {
    if stopped {
        return Some(Pause::Stopped);
    }
    match crate::risk::load(dir) {
        Err(_) => Some(Pause::UnreadableAutonomy),
        Ok(r) if r.action_threshold() <= crate::risk::Level::High => Some(Pause::Autonomy),
        Ok(_) => None,
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Shown {
    pub pause: Option<Pause>,
    /// How many folders qualify.
    pub folders: usize,
    /// Whether a run is under way.
    pub running: bool,
    /// The projects in bd whose folder is left alone, since one that isn't uses it too.
    pub left_out: Vec<String>,
    /// The latest run of each folder that still has a project.
    pub runs: Vec<Run>,
}

/// What Settings shows.
pub fn shown(busy: &Busy, stopped: bool, dir: &Path, saved: &[Saved]) -> Result<Shown> {
    let (mut folders, mut runs) = (0, Vec::<Run>::new());
    let last = latest(dir)?;
    let names = names(saved, &last);
    // A name counts as the folder of one it is like, until a run of it says they are two.
    let elsewhere = |name: &Place, run: Option<&Run>| {
        let apart = |other: &Place| run.is_some_and(|r| r.apart.contains(other));
        saved
            .iter()
            .filter(|s| !s.beads)
            .map(Saved::place)
            .any(|other| alike(&other, name) && !apart(&other))
    };
    let mut left_out = Vec::new();
    for s in saved.iter().filter(|s| s.beads) {
        let looked_at = names.iter().any(|(name, run)| {
            *name == s.place()
                && run.is_none_or(|r| r.outcome != Outcome::LeftOut)
                && !elsewhere(name, *run)
        });
        if !looked_at && !left_out.contains(&s.project) {
            left_out.push(s.project.clone());
        }
    }
    for (n, (name, run)) in names.iter().enumerate() {
        let told = |(at, (other, run)): (usize, &(Place, Option<&Run>))| {
            (run.is_some() || at < n) && alike(other, name)
        };
        if elsewhere(name, *run) {
            continue;
        }
        match run {
            // Told once, whichever of its names it goes by here.
            Some(run) if run.outcome == Outcome::LeftOut || runs.contains(run) => continue,
            Some(run) => runs.push((*run).clone()),
            None if names.iter().enumerate().any(told) => continue,
            None => {}
        }
        folders += 1;
    }
    Ok(Shown {
        pause: pause(stopped, dir),
        folders,
        left_out,
        running: busy.running.load(Ordering::SeqCst),
        runs,
    })
}

/// Each name a folder is saved under that no project with its tasks elsewhere than bd has too, with
/// its latest run. One that was left out for a project no longer there counts as never run.
fn names<'a>(saved: &[Saved], last: &'a BTreeMap<Place, Run>) -> Vec<(Place, Option<&'a Run>)> {
    let elsewhere: BTreeSet<Place> = saved
        .iter()
        .filter(|s| !s.beads)
        .map(Saved::place)
        .collect();
    let mut found: Vec<(Place, Option<&Run>)> = Vec::new();
    for s in saved {
        let name = s.place();
        if elsewhere.contains(&name) || found.iter().any(|(one, _)| *one == name) {
            continue;
        }
        let run = last.get(&name).filter(|run| {
            run.outcome != Outcome::LeftOut || run.places().any(|p| elsewhere.contains(&p))
        });
        found.push((name, run));
    }
    found
}

pub trait World {
    fn projects(&self) -> Result<Vec<Saved>>;
    /// Runs `script` on `host`; `None` when `cancelled` ended it.
    fn run(
        &self,
        host: &str,
        script: &str,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Option<Output>>;
    /// Runs a short `script` on `host` beside a run under way there, whatever is stopped.
    fn tell(&self, host: &str, script: &str) -> Result<()>;
}

/// The latest run of each folder, by every name it had then. A line cut off by a crash is passed over.
fn latest(dir: &Path) -> Result<BTreeMap<Place, Run>> {
    let mut last = BTreeMap::new();
    for line in lines(dir)? {
        if let Line::Run(run) = line {
            last.extend(run.places().map(|p| (p, run.clone())));
        }
    }
    Ok(last)
}

fn lines(dir: &Path) -> Result<Vec<Line>> {
    let text = match std::fs::read(dir.join(LOG)) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("the cleanup log can't be read: {e}")),
    };
    Ok(text
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect())
}

/// Removals that were under way when Yoke last quit. Read it before the first `tick`, whose own
/// removals would look the same.
pub fn unfinished(dir: &Path, now: i64) -> Result<Vec<Lost>> {
    let mut left = BTreeMap::new();
    for line in lines(dir)? {
        match line {
            Line::Removing { at, host, id, .. } if !id.is_empty() && now - at < DAY => {
                left.insert(id, host);
            }
            Line::Ended { id } => {
                left.remove(&id);
            }
            _ => {}
        }
    }
    let since = Instant::now();
    Ok(left
        .into_iter()
        .map(|(id, host)| Lost { host, id, since })
        .collect())
}

/// Logs the run that Yoke quit during, so Settings names the worktree whose removal nobody saw end.
/// Call it before `end`, which notes that removal as over.
pub fn log_quit(dir: &Path) -> Result<()> {
    let mut left = BTreeMap::new();
    for line in lines(dir)? {
        match line {
            Line::Removing {
                id, run: Some(run), ..
            } => {
                left.insert(id, run);
            }
            Line::Ended { id } => {
                left.remove(&id);
            }
            // A later run of the folder says how things are now.
            Line::Run(run) => left.retain(|_, l| !l.places().any(|p| run.places().any(|q| p == q))),
            Line::Removing { .. } => {}
        }
    }
    left.into_values()
        .try_for_each(|run| append(dir, &Line::Run(run)))
}

/// Tells each of those to end, whatever is stopped, trying again until its Mac answers.
pub fn end(mut left: Vec<Lost>, world: &dyn World, dir: &Path) {
    Lost::tell(&mut left, world, dir);
    while !left.is_empty() {
        std::thread::sleep(TELL_AGAIN);
        Lost::tell(&mut left, world, dir);
    }
}

fn append(dir: &Path, line: &Line) -> Result<()> {
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(LOG))?;
        // Starts on a line of its own even after one a crash cut off.
        writeln!(f, "\n{}", serde_json::to_string(line)?)?;
        f.sync_all()
    };
    write().map_err(|e| format!("the cleanup log can't be written: {e}"))
}

fn due(last: Option<&Run>, now: i64) -> bool {
    last.is_none_or(|run| {
        let wait = match run.outcome {
            Outcome::Done | Outcome::LeftOut => DAY,
            Outcome::Failed => RETRY,
            Outcome::Stopped => 0,
        };
        // A clock set back must not hold it off until that time comes round again.
        now < run.at || now - run.at >= wait
    })
}

/// The file that tells one removal to end, on the Mac it runs on.
fn stop_file(id: &str) -> String {
    format!("\"$HOME/.yoke/build-cleanup.stop-{id}\"")
}

/// Ends the removal with that id.
fn end_removal(id: &str) -> String {
    format!(": > {}\n", stop_file(id))
}

/// The removal `script` runs: those folders of one worktree, and the id of its stop file.
struct Removal<'a> {
    worktree: &'a str,
    folders: &'a [Cleared],
    id: &'a str,
}

/// A look, or with `only` a removal.
fn script(t: &Target, only: Option<Removal>) -> String {
    let mut args = format!(
        "--project {} --manifest \"$HOME/.yoke/build-cleanup.jsonl\"",
        sh_quote(&t.folder)
    );
    if t.swarms.iter().any(|s| !s.is_empty()) {
        for s in &t.swarms {
            args.push_str(&format!(" --swarm {}", sh_quote(s)));
        }
    }
    for (flag, folders) in [
        ("--elsewhere", &t.elsewhere),
        ("--unsure", &t.unsure),
        ("--beside", &t.beside),
    ] {
        for f in folders {
            args.push_str(&format!(" {flag} {}", sh_quote(f)));
        }
    }
    if let Some(r) = only {
        args.push_str(&format!(" --apply --only {}", sh_quote(r.worktree)));
        for f in r.folders {
            args.push_str(&format!(" --artifact {}", sh_quote(&f.folder)));
        }
        args.push_str(&format!(" --stop-file {}", stop_file(r.id)));
    }
    send(&args)
}

/// The script, run on a Mac with these arguments.
fn send(args: &str) -> String {
    // `exec`, so ending the call ends the look itself and not only the shell around it.
    format!(
        "PATH=\"$HOME/.local/share/yoke-worker/bin:$HOME/.local/bin:$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/sbin\"; export PATH\n\
no_python() {{ ioreg -rd1 -c IOPlatformExpertDevice; exit {NO_PYTHON}; }}\n\
py=$(command -v python3) || no_python\n\
[ \"$py\" != /usr/bin/python3 ] || xcode-select -p >/dev/null 2>&1 || no_python\n\
mkdir -p \"$HOME/.yoke\" || exit 1\n\
exec nice -n 10 \"$py\" -I - {args} <<'YOKE_BUILD_CLEANUP'\n{SCRIPT}\nYOKE_BUILD_CLEANUP\n"
    )
}

#[derive(Deserialize)]
struct Report {
    mode: String,
    /// None in a refusal only.
    #[serde(default)]
    items: Option<Vec<Item>>,
    #[serde(default)]
    free_bytes: Option<Free>,
    #[serde(default)]
    stopped: Option<String>,
    /// Told to end. What it had removed by then is in `items`.
    #[serde(default)]
    ended: bool,
    #[serde(default)]
    reason: Option<String>,
    /// Checkouts that couldn't be checked, and why. The others were.
    #[serde(default)]
    failed: Vec<String>,
    /// Those a project whose tasks aren't in bd uses.
    #[serde(default)]
    left_alone: Vec<String>,
}
#[derive(Deserialize)]
struct Item {
    worktree: String,
    #[serde(default)]
    artifact: String,
    action: Action,
    #[serde(default)]
    reason: Option<String>,
    /// Kept because it couldn't be checked, not because a check said to keep it.
    #[serde(default)]
    unchecked: bool,
}
#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Action {
    Skip,
    WouldRemove,
    Removed,
    Error,
}
impl Item {
    /// Whether a run in `mode` can say this. A look that removed something isn't believed either.
    fn fits(&self, mode: &str) -> bool {
        match self.action {
            Action::Skip => true,
            Action::WouldRemove => mode == "dry-run" && self.known(),
            Action::Removed | Action::Error => mode == "apply" && self.known(),
        }
    }
    fn trouble(&self) -> Option<String> {
        let why = self.reason.as_deref().unwrap_or("no reason given");
        self.unchecked.then(|| format!("{}: {why}", self.worktree))
    }
    fn known(&self) -> bool {
        FOLDERS.contains(&self.artifact.as_str())
    }
}
#[derive(Deserialize)]
struct Free {
    before: u64,
    after: u64,
}

/// Why there is no report of what was asked.
enum NoReport {
    /// It was refused before it touched anything.
    Refused(String),
    /// It may have run.
    Lost(String),
}

fn report(out: &Output, mode: &str) -> std::result::Result<Report, NoReport> {
    if out.code == Some(NO_PYTHON) {
        return Err(NoReport::Refused(
            "that Mac has no Python to check with".into(),
        ));
    }
    let r: Report = serde_json::from_str(&out.stdout).map_err(|_| {
        NoReport::Lost(format!(
            "the check ended without a report: {}",
            out.stderr
                .trim()
                .lines()
                .last()
                .unwrap_or("no reason given")
        ))
    })?;
    if r.mode == "refused" {
        return Err(NoReport::Refused(
            r.reason.unwrap_or_else(|| "the check was refused".into()),
        ));
    }
    let fits = |items: &Vec<Item>| items.iter().all(|i| i.fits(mode));
    if r.mode != mode || !r.items.as_ref().is_some_and(fits) {
        return Err(NoReport::Lost("the check's report makes no sense".into()));
    }
    Ok(r)
}

/// What a Mac says of the folders asked about.
#[derive(Deserialize)]
struct Here {
    mode: String,
    /// The same whatever name the Mac is reached by.
    mac: String,
    login: u64,
    /// What each leads to there: the same for two names of one folder, none for one not there.
    folders: BTreeMap<String, Option<String>>,
    /// Those it couldn't tell of.
    unread: BTreeSet<String>,
}

/// Which Mac one with no Python is, which it says in place of an answer.
fn hardware(out: &Output) -> Option<&str> {
    let (_, id) = out.stdout.split_once("\"IOPlatformUUID\" = \"")?;
    let (id, _) = id.split_once('"')?;
    (out.code == Some(NO_PYTHON)).then_some(id)
}

/// Asks `host` which folder each of these is there; `None` when `cancelled` ended it. Which Mac it
/// is goes in `macs`, even when it can't say more.
fn ask(
    world: &dyn World,
    host: &str,
    folders: &BTreeSet<&str>,
    macs: &mut BTreeMap<String, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<Here>> {
    let quoted: Vec<_> = folders.iter().map(|f| sh_quote(f)).collect();
    let args = format!("--places {}", quoted.join(" "));
    let Some(out) = world.run(host, &send(&args), PLACES, cancelled)? else {
        return Ok(None);
    };
    let told = |h: &Here| {
        h.mode == "places"
            && folders
                .iter()
                .all(|f| h.folders.contains_key(*f) || h.unread.contains(*f))
    };
    match serde_json::from_str::<Here>(&out.stdout) {
        Ok(here) if told(&here) => {
            macs.insert(host.into(), here.mac.clone());
            return Ok(Some(here));
        }
        _ => {}
    }
    if let Some(mac) = hardware(&out) {
        macs.insert(host.into(), mac.into());
    }
    Err(match report(&out, "places") {
        Err(NoReport::Refused(e) | NoReport::Lost(e)) => e,
        Ok(_) => "the check's report makes no sense".into(),
    })
}

/// One folder on one Mac, with every project saved in it.
struct Group {
    target: Target,
    names: Vec<Place>,
    also: Vec<(String, String)>,
    apart: Vec<(String, String)>,
    beads: bool,
    /// Why it isn't known which projects share it. Nothing goes then.
    doubt: Option<String>,
}

/// Sorts the projects by the folder each is in, as the Macs themselves tell it; `None` when
/// `cancelled` ended it. Two names of one folder, or of one Mac, can't be told to be that from here.
/// What a Mac said before is no help: its name may lead to another one since.
fn sort_out(
    world: &dyn World,
    saved: &[Saved],
    cancelled: &dyn Fn() -> bool,
) -> Option<Vec<Group>> {
    let folders: BTreeSet<&str> = saved.iter().map(|s| s.folder.as_str()).collect();
    // By each name as it is written: ssh may lead two that differ only in case to two Macs.
    let mut macs: BTreeMap<&str, Result<Here>> = BTreeMap::new();
    let mut known = BTreeMap::new();
    for s in saved {
        if let std::collections::btree_map::Entry::Vacant(mac) = macs.entry(s.host.as_str()) {
            // Every Mac is asked about every folder, since any of them may be this one.
            mac.insert(match ask(world, &s.host, &folders, &mut known, cancelled) {
                Ok(None) => return None,
                Ok(Some(here)) => Ok(here),
                Err(e) => Err(e),
            });
        }
    }
    let mac = |s: &Saved| macs[s.host.as_str()].as_ref();
    let at = |s: &Saved| {
        let here = mac(s).ok()?;
        let folder = here.folders.get(&s.folder)?.as_deref()?;
        Some((here.mac.as_str(), folder))
    };
    let untold = |s: &Saved| match mac(s) {
        Ok(here) if here.unread.contains(&s.folder) => Some("its folder can't be looked in"),
        Ok(_) => None,
        Err(e) => Some(e.as_str()),
    };
    let mut groups: Vec<Vec<&Saved>> = Vec::new();
    for s in saved {
        let same = |g: &&mut Vec<&Saved>| match (at(g[0]), at(s)) {
            (None, None) => alike(&g[0].place(), &s.place()),
            (one, other) => one == other,
        };
        match groups.iter_mut().find(same) {
            Some(g) => g.push(s),
            None => groups.push(vec![s]),
        }
    }
    let doubt = |g: &[&Saved]| {
        let first = g[0];
        if let Some(why) = untold(first) {
            return Some(why.to_string());
        }
        let (Ok(here), Some((_, folder))) = (mac(first), at(first)) else {
            return None;
        };
        if g.iter()
            .any(|s| mac(s).is_ok_and(|h| h.login != here.login))
        {
            return Some("projects under two logins of that Mac use this folder".into());
        }
        // It could be this same Mac under another name, unless it just said it is another one.
        let other = saved.iter().find(|s| {
            let named = known.get(&s.host);
            untold(s).is_some()
                && named.is_none_or(|mac| *mac == here.mac)
                && (here.unread.contains(&s.folder)
                    || here.folders.get(&s.folder).and_then(|f| f.as_deref()) == Some(folder))
        })?;
        Some(format!(
            "it can't be told whether {} on {} uses this folder too: {}",
            other.project,
            other.host,
            untold(other)?
        ))
    };
    // A run looks in every checkout the project's agents work in, where other projects may be too. The
    // script counts the swarms on its Mac itself; what only Yoke knows of those projects it is told.
    let others = |first: &Saved| {
        let (mut elsewhere, mut unsure, mut beside) =
            (BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
        let Ok(here) = mac(first) else {
            return (elsewhere, unsure, beside);
        };
        for s in saved {
            let (its_mac, asked) = match mac(s) {
                Ok(there) => (Some(&there.mac), there.login == here.login),
                Err(_) => (known.get(&s.host), false),
            };
            if its_mac.is_some_and(|mac| *mac != here.mac) {
                continue;
            }
            if its_mac.is_some() && !s.beads {
                elsewhere.insert(s.folder.clone());
            } else if !asked {
                unsure.insert(s.folder.clone());
            } else if s.folder != first.folder && (at(s).is_none() || at(s) != at(first)) {
                // Two folders that had no answer may be two places by the time of the look.
                beside.insert(s.folder.clone());
            }
        }
        (elsewhere, unsure, beside)
    };
    let group = |g: Vec<&Saved>| {
        let (elsewhere, unsure, beside) = others(g[0]);
        let mut one = Group {
            target: Target {
                project: g[0].project.clone(),
                host: g[0].host.clone(),
                folder: g[0].folder.clone(),
                swarms: Vec::new(),
                elsewhere: elsewhere.into_iter().collect(),
                unsure: unsure.into_iter().collect(),
                beside: beside.into_iter().collect(),
            },
            names: Vec::new(),
            also: Vec::new(),
            apart: Vec::new(),
            beads: g.iter().all(|s| s.beads),
            doubt: doubt(&g),
        };
        for s in g {
            if !one.target.swarms.contains(&s.swarm) {
                one.target.swarms.push(s.swarm.clone());
            }
            if !one.names.contains(&s.place()) {
                if !one.names.is_empty() {
                    one.also.push((s.host.clone(), s.folder.clone()));
                }
                one.names.push(s.place());
            }
        }
        let others = saved
            .iter()
            .map(Saved::place)
            .filter(|p| !one.names.contains(p));
        let like = others.filter(|p| one.names.iter().any(|name| alike(name, p)));
        one.apart = like.collect::<BTreeSet<_>>().into_iter().collect();
        one
    };
    Some(groups.into_iter().map(group).collect())
}

fn cleared(worktree: &str, folder: &str) -> Cleared {
    let undo = match folder {
        "node_modules" => format!("run npm ci in {worktree}"),
        _ => format!("run cargo build in {worktree}/src-tauri"),
    };
    Cleared {
        worktree: worktree.into(),
        folder: folder.into(),
        undo,
    }
}

/// A removal whose end nobody saw. It may be going on there with nobody to hear of a Stop, so it is
/// told to end whatever is stopped.
pub struct Lost {
    host: String,
    id: String,
    since: Instant,
}
impl Lost {
    /// Tells each its end, and keeps those that couldn't be told and may still be at work.
    fn tell(all: &mut Vec<Lost>, world: &dyn World, dir: &Path) {
        all.retain(|l| {
            if l.since.elapsed() >= REMOVE {
                return false;
            }
            let told = world.tell(&l.host, &end_removal(&l.id)).is_ok();
            if told {
                ended(dir, &l.id);
            }
            !told
        });
    }
}

/// Notes that a removal needs no telling after a restart. Without the note it is told once more,
/// which does nothing to one that is over.
fn ended(dir: &Path, id: &str) {
    let _ = append(dir, &Line::Ended { id: id.into() });
}

/// One folder's run, or `None` when Stop or Autonomy ended it before anything was removed.
fn clean(
    world: &dyn World,
    dir: &Path,
    group: &Group,
    now: i64,
    paused: &dyn Fn() -> bool,
    changed: &dyn Fn() -> bool,
    lost: &mut Vec<Lost>,
) -> Result<Option<Run>> {
    let t = &group.target;
    let mut run = Run::new(group, now);
    if !group.beads {
        run.outcome = Outcome::LeftOut;
        return Ok(Some(run));
    }
    let failed = |mut run: Run, why: String| {
        run.outcome = Outcome::Failed;
        run.problem = Some(why);
        Ok(Some(run))
    };
    if let Some(why) = &group.doubt {
        return failed(run, why.clone());
    }
    let look = match world.run(&t.host, &script(t, None), LOOK, paused) {
        Ok(None) => return Ok(None),
        Ok(Some(out)) => report(&out, "dry-run"),
        Err(e) => Err(NoReport::Lost(e)),
    };
    let look = match look {
        Ok(look) => look,
        Err(NoReport::Refused(e) | NoReport::Lost(e)) => return failed(run, e),
    };
    run.left_alone = !look.left_alone.is_empty();
    // What couldn't be checked holds up nothing else, and is told once the rest is done.
    let mut unchecked = look.failed;
    unchecked.extend(look.items.iter().flatten().filter_map(Item::trouble));
    let mut found: BTreeMap<String, Vec<Cleared>> = BTreeMap::new();
    for i in look
        .items
        .iter()
        .flatten()
        .filter(|i| i.action == Action::WouldRemove)
    {
        found
            .entry(i.worktree.clone())
            .or_default()
            .push(cleared(&i.worktree, &i.artifact));
    }
    for (n, (worktree, folders)) in found.into_iter().enumerate() {
        if paused() {
            run.outcome = Outcome::Stopped;
            return Ok((n > 0).then_some(run));
        }
        // What the script was told of the other projects no longer holds.
        if changed() {
            if n == 0 {
                return Ok(None);
            }
            return failed(run, "the projects in Yoke changed during the run".into());
        }
        // Only what the log names below, whatever else there has become ready to go since.
        let id = crate::store::new_id();
        let remove = script(
            t,
            Some(Removal {
                worktree: &worktree,
                folders: &folders,
                id: &id,
            }),
        );
        let named: Vec<_> = folders.iter().map(|f| f.folder.clone()).collect();
        append(
            dir,
            &Line::Removing {
                at: now,
                project: t.project.clone(),
                host: t.host.clone(),
                folders,
                id: id.clone(),
                run: Some(Run {
                    outcome: Outcome::Stopped,
                    unconfirmed: Some(worktree.clone()),
                    problem: Some("Yoke quit during a removal".into()),
                    ..run.clone()
                }),
            },
        )?;
        let told = Cell::new(false);
        let tried: Cell<Option<Instant>> = Cell::new(None);
        // Never cancels the call, which waits for the script to put things back and say so.
        let tell_to_end = || {
            if !told.get() && tried.get().is_none_or(|at| at.elapsed() >= TELL_AGAIN) && paused() {
                told.set(world.tell(&t.host, &end_removal(&id)).is_ok());
                tried.set(Some(Instant::now()));
            }
            false
        };
        let removed = world
            .run(&t.host, &remove, REMOVE, &tell_to_end)
            .and_then(|out| out.ok_or_else(|| "the removal was cut off".into()))
            .map_err(NoReport::Lost)
            .and_then(|out| report(&out, "apply"))
            .and_then(|r| {
                let mut items = r.items.iter().flatten().peekable();
                if items.peek().is_none() && r.stopped.is_none() && r.failed.is_empty() && !r.ended
                {
                    Err(NoReport::Lost("the report names no folder".into()))
                } else if !items.all(|i| {
                    i.worktree == worktree
                        && (i.action == Action::Skip || named.contains(&i.artifact))
                }) {
                    Err(NoReport::Lost("the report is about another folder".into()))
                } else {
                    Ok(r)
                }
            });
        if told.get() || !matches!(removed, Err(NoReport::Lost(_))) {
            ended(dir, &id);
        }
        let removed = match removed {
            Ok(removed) => removed,
            Err(NoReport::Refused(e)) => return failed(run, e),
            Err(NoReport::Lost(e)) => {
                if !told.get() {
                    lost.push(Lost {
                        host: t.host.clone(),
                        id,
                        since: Instant::now(),
                    });
                }
                run.unconfirmed = Some(worktree);
                return failed(run, e);
            }
        };
        if let Some(free) = &removed.free_bytes {
            run.free_before.get_or_insert(free.before);
            run.free_after = Some(free.after);
        }
        unchecked.extend(removed.items.iter().flatten().filter_map(Item::trouble));
        for i in removed.items.iter().flatten() {
            match i.action {
                Action::Removed => run.cleared.push(cleared(&i.worktree, &i.artifact)),
                Action::Error => run.unconfirmed = Some(i.worktree.clone()),
                Action::Skip | Action::WouldRemove => {}
            }
        }
        if removed.ended {
            run.outcome = Outcome::Stopped;
            return Ok(Some(run));
        }
        let error = removed
            .items
            .into_iter()
            .flatten()
            .find(|i| i.action == Action::Error);
        let why = removed.stopped.or(error.map(|i| {
            i.reason
                .unwrap_or_else(|| "a folder couldn't be removed".into())
        }));
        if let Some(why) = why.or(removed.failed.into_iter().next()) {
            return failed(run, why);
        }
    }
    if !unchecked.is_empty() {
        return failed(run, unchecked.join("; "));
    }
    Ok(Some(run))
}

/// Keeps runs to one at a time: a removal can outlast a Stop and the Resume after it, which starts
/// another loop.
#[derive(Default)]
pub struct Busy {
    one: Mutex<()>,
    running: AtomicBool,
}
/// The app's own.
pub static BUSY: Busy = Busy {
    one: Mutex::new(()),
    running: AtomicBool::new(false),
};

/// Says a run is under way for as long as it is held.
struct Running<'a>(&'a AtomicBool);
impl<'a> Running<'a> {
    fn new(running: &'a AtomicBool) -> Self {
        running.store(true, Ordering::SeqCst);
        Self(running)
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Cleans up every folder that is due, one after another, then goes on telling the removals it lost
/// touch with to end. Nothing waits for that: the next run can start beside it.
pub fn tick(
    busy: &Busy,
    world: &dyn World,
    dir: &Path,
    now: i64,
    paused: &dyn Fn() -> bool,
) -> Result<()> {
    let mut lost = Vec::new();
    let ran = clean_due(busy, world, dir, now, paused, &mut lost);
    end(lost, world, dir);
    ran
}

fn clean_due(
    busy: &Busy,
    world: &dyn World,
    dir: &Path,
    now: i64,
    paused: &dyn Fn() -> bool,
    lost: &mut Vec<Lost>,
) -> Result<()> {
    let _one = match busy.one.try_lock() {
        Ok(one) => one,
        Err(TryLockError::Poisoned(one)) => one.into_inner(),
        Err(TryLockError::WouldBlock) => return Ok(()),
    };
    if paused() {
        return Ok(());
    }
    let last = latest(dir)?;
    let saved = world.projects()?;
    let wanted: BTreeSet<Place> = names(&saved, &last)
        .into_iter()
        .filter(|(_, run)| due(*run, now))
        .map(|(name, _)| name)
        .collect();
    if wanted.is_empty() {
        return Ok(());
    }
    let changed = || world.projects().ok().as_ref() != Some(&saved);
    let Some(groups) = sort_out(world, &saved, paused) else {
        return Ok(());
    };
    for group in groups {
        Lost::tell(lost, world, dir);
        if paused() {
            return Ok(());
        }
        if !group.names.iter().any(|name| wanted.contains(name)) {
            continue;
        }
        // The next look sorts them out as they are by then.
        if changed() {
            return Ok(());
        }
        let _running = Running::new(&busy.running);
        if let Some(run) = clean(world, dir, &group, now, paused, &changed, lost)? {
            append(dir, &Line::Run(run))?;
        }
    }
    Ok(())
}

/// A Mac's name and a path on it.
type Place = (String, String);

/// Whether two names are of one folder as most Macs' disks compare them, where neither letter case nor
/// how an accent is written counts. A case-sensitive disk can hold both, so it is only a guess for when
/// their Mac hasn't said. A Mac's own name counts as it is, since ssh may lead another spelling of it to
/// another Mac.
fn alike(one: &Place, other: &Place) -> bool {
    let folded = |s: &str| -> String { s.nfd().flat_map(char::to_lowercase).nfd().collect() };
    one.0 == other.0 && folded(&one.1) == folded(&other.1)
}

pub struct Live<'a>(pub &'a KitchenBridge);

impl World for Live<'_> {
    fn projects(&self) -> Result<Vec<Saved>> {
        let store = self.0.store();
        let projects = store.load_projects().map_err(|e| e.to_string())?;
        projects
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !p.folder.is_empty())
            .map(|p| {
                let tasks = store.storage(&p.id).map_err(|e| e.to_string())?.tasks;
                Ok(Saved {
                    project: p.name,
                    host: p.kitchen.host,
                    folder: p.folder,
                    swarm: p.kitchen.name,
                    beads: tasks == crate::storage::Tasks::Beads,
                })
            })
            .collect()
    }

    fn run(
        &self,
        host: &str,
        script: &str,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Option<Output>> {
        self.0
            .run_script_until(host, script, timeout, cancelled)
            .map_err(|e| e.to_string())
    }

    fn tell(&self, host: &str, script: &str) -> Result<()> {
        let out = self.0.run_script(host, script).map_err(|e| e.to_string())?;
        if out.success() {
            Ok(())
        } else {
            Err(out.stderr.trim().to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::cell::RefCell;
    use std::fs;

    struct Fake {
        targets: Vec<Target>,
        /// The worktrees a look finds.
        found: Vec<&'static str>,
        /// What removing one answers, instead of having removed it.
        answer: Option<Result<String>>,
        /// The one worktree `answer` is for; every one when unset.
        answer_for: Option<&'static str>,
        look: Option<Result<String>>,
        calls: RefCell<Vec<String>>,
        /// Paused once this many calls were made.
        pause_after: Cell<usize>,
        /// Whether Stop comes while a removal is under way.
        stop_during: bool,
        /// What was told to a Mac with a removal under way.
        told: RefCell<Vec<String>>,
        /// How many times telling one fails first.
        deaf: Cell<usize>,
        /// Called at each try to tell one.
        on_tell: Option<Box<dyn Fn()>>,
        /// What a Mac says of the folders, instead of each name being a folder of its own there.
        here: Option<fn(&str) -> Result<String>>,
        /// How many times a Mac was asked that.
        placed: Cell<usize>,
        /// Another project is in Yoke once this many calls were made.
        added_after: Cell<usize>,
    }

    fn saved(targets: &[Target]) -> Vec<Saved> {
        let each = |t: &Target| {
            let one = |swarm: &String| Saved {
                project: t.project.clone(),
                host: t.host.clone(),
                folder: t.folder.clone(),
                swarm: swarm.clone(),
                beads: !swarm.starts_with("linear"),
            };
            t.swarms.iter().map(one).collect::<Vec<_>>()
        };
        targets.iter().flat_map(each).collect()
    }

    /// What Mac `mac` says of these folders: what each leads to there, or that it can't tell.
    fn places(mac: &str, login: u64, folders: &[(&str, Option<&str>)], unread: &[&str]) -> String {
        let folders: BTreeMap<_, _> = folders.iter().copied().collect();
        serde_json::json!({"mode":"places","mac":mac,"login":login,"folders":folders,"unread":unread})
            .to_string()
    }

    fn target(host: &str, folder: &str) -> Target {
        Target {
            project: "App".into(),
            host: host.into(),
            folder: folder.into(),
            swarms: vec![String::new()],
            elsewhere: Vec::new(),
            unsure: Vec::new(),
            beside: Vec::new(),
        }
    }

    fn fake(found: &[&'static str]) -> Fake {
        Fake {
            targets: vec![target("local", "/p")],
            found: found.to_vec(),
            answer: None,
            answer_for: None,
            look: None,
            calls: RefCell::default(),
            pause_after: Cell::new(usize::MAX),
            stop_during: false,
            told: RefCell::default(),
            deaf: Cell::new(0),
            on_tell: None,
            here: None,
            placed: Cell::new(0),
            added_after: Cell::new(usize::MAX),
        }
    }

    impl Fake {
        fn paused(&self) -> bool {
            self.calls.borrow().len() >= self.pause_after.get()
        }
        fn tick(&self, dir: &Path, now: i64) -> Result<()> {
            tick(&Busy::default(), self, dir, now, &|| self.paused())
        }
        fn calls(&self) -> Vec<String> {
            self.calls.borrow().clone()
        }
    }

    fn out(stdout: String) -> Option<Output> {
        Some(Output {
            code: Some(0),
            stdout,
            stderr: String::new(),
        })
    }

    impl World for Fake {
        fn projects(&self) -> Result<Vec<Saved>> {
            let mut all = saved(&self.targets);
            if self.calls.borrow().len() >= self.added_after.get() {
                all.extend(saved(&[target("local", "/p/sub")]));
            }
            Ok(all)
        }
        fn run(
            &self,
            host: &str,
            script: &str,
            _: Duration,
            cancelled: &dyn Fn() -> bool,
        ) -> Result<Option<Output>> {
            // The command alone: the script after it names its own flags.
            let script = script.split("<<").next().unwrap();
            if script.contains(" --places ") {
                self.placed.set(self.placed.get() + 1);
                if let Some(here) = self.here {
                    // A Mac with no Python says which one it is, and nothing else.
                    let code = |o: Output| Output {
                        code: Some(if o.stdout.starts_with('{') {
                            0
                        } else {
                            NO_PYTHON
                        }),
                        ..o
                    };
                    return here(host).map(|said| out(said).map(code));
                }
                let folders: Vec<_> = self.targets.iter().map(|t| t.folder.as_str()).collect();
                let folders: Vec<_> = folders.iter().map(|f| (*f, Some(*f))).collect();
                return Ok(out(places(host, 501, &folders, &[])));
            }
            let only = self
                .found
                .iter()
                .find(|w| script.contains(&format!("--only {} ", sh_quote(w))));
            assert_eq!(only.is_some(), script.contains("--apply"));
            // A removal is told which folder the look found, and no other.
            assert_eq!(only.is_some(), script.contains("--artifact node_modules "));
            assert!(!script.contains("src-tauri/target"));
            self.calls
                .borrow_mut()
                .push(format!("{host} {}", only.unwrap_or(&"look")));
            let Some(w) = only else {
                if cancelled() {
                    return Ok(None);
                }
                if let Some(look) = &self.look {
                    return look.clone().map(out);
                }
                let items: Vec<_> = self
                    .found
                    .iter()
                    .map(|w| serde_json::json!({"worktree":w,"artifact":"node_modules","action":"would-remove"}))
                    .chain([serde_json::json!({"worktree":"/busy","action":"skip","reason":"dirty checkout"})])
                    .collect();
                return Ok(out(
                    serde_json::json!({"mode":"dry-run","items":items}).to_string()
                ));
            };
            // A removal's call is never cut off: the script is told to end instead. A pause due after
            // this call hasn't come yet while it runs.
            if !self.paused() {
                assert!(!cancelled());
            }
            assert!(self.told.borrow().is_empty());
            if self.stop_during {
                self.pause_after.set(0);
                let began = Instant::now();
                while self.told.borrow().is_empty() && began.elapsed() < TELL_AGAIN * 3 {
                    assert!(!cancelled());
                    std::thread::sleep(Duration::from_millis(20));
                }
                // Told once is enough.
                assert!(!cancelled());
                let (_, id) = script.split_once("--stop-file ").unwrap();
                assert_eq!(
                    self.told.borrow().as_slice(),
                    [format!("{host} : > {}\n", id.trim())]
                );
            }
            let mine = self.answer_for.is_none_or(|one| one == *w);
            if let Some(answer) = self.answer.as_ref().filter(|_| mine) {
                return answer.clone().map(out);
            }
            let n = self.calls.borrow().len() as u64;
            Ok(out(serde_json::json!({
                "mode":"apply",
                "items":[{"worktree":w,"artifact":"node_modules","action":"removed"}],
                "free_bytes":{"before":n*100,"after":n*100+50},
            })
            .to_string()))
        }
        fn tell(&self, host: &str, script: &str) -> Result<()> {
            if let Some(f) = &self.on_tell {
                f();
            }
            if self.deaf.get() > 0 {
                self.deaf.set(self.deaf.get() - 1);
                return Err("no answer".into());
            }
            self.told.borrow_mut().push(format!("{host} {script}"));
            Ok(())
        }
    }

    fn run_of(dir: &Path) -> Run {
        latest(dir).unwrap().into_values().next().expect("a run")
    }

    #[test]
    fn a_run_clears_what_the_look_found_and_logs_the_disks_own_free_space() {
        let d = tempfile::tempdir().unwrap();
        let w = fake(&["/a", "/b"]);
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["local look", "local /a", "local /b"]);
        let run = run_of(d.path());
        assert_eq!(run.outcome, Outcome::Done);
        assert_eq!(
            run.cleared
                .iter()
                .map(|c| c.undo.as_str())
                .collect::<Vec<_>>(),
            ["run npm ci in /a", "run npm ci in /b"]
        );
        // Before the first and after the last.
        assert_eq!((run.free_before, run.free_after), (Some(200), Some(350)));
        // Each removal was in the log before it started.
        let log = fs::read_to_string(d.path().join(LOG)).unwrap();
        let events: Vec<_> = log
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["event"].clone())
            .collect();
        assert_eq!(events, ["removing", "ended", "removing", "ended", "run"]);
    }

    #[test]
    fn each_folder_is_done_once_a_day_and_a_failed_one_sooner() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&[]);
        w.tick(d.path(), 1000).unwrap();
        w.tick(d.path(), 1000 + DAY - 1).unwrap();
        assert_eq!(w.calls().len(), 1);
        w.look = Some(Err("asleep".into()));
        w.tick(d.path(), 1000 + DAY).unwrap();
        assert_eq!(run_of(d.path()).problem.as_deref(), Some("asleep"));
        w.tick(d.path(), 1000 + DAY + RETRY - 1).unwrap();
        assert_eq!(w.calls().len(), 2);
        w.tick(d.path(), 1000 + DAY + RETRY).unwrap();
        assert_eq!(w.calls().len(), 3);
        // A clock set back doesn't hold it off.
        w.tick(d.path(), 5).unwrap();
        assert_eq!(w.calls().len(), 4);
    }

    #[test]
    fn one_mac_that_fails_holds_up_no_other() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&[]);
        w.look = Some(Err("asleep".into()));
        w.targets.push(target("box", "/p"));
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["local look", "box look"]);
        assert_eq!(latest(d.path()).unwrap().len(), 2);
    }

    #[test]
    fn stop_ends_it_before_the_next_removal_and_resume_takes_it_up_again() {
        let d = tempfile::tempdir().unwrap();
        let w = fake(&["/a", "/b"]);
        w.pause_after.set(2);
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["local look", "local /a"]);
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Stopped, 1));
        w.tick(d.path(), 1001).unwrap();
        assert_eq!(w.calls().len(), 2);
        w.pause_after.set(usize::MAX);
        w.tick(d.path(), 1002).unwrap();
        assert_eq!(w.calls()[2], "local look");
    }

    #[test]
    fn a_project_added_during_a_run_ends_it_before_the_next_removal() {
        for (after, calls) in [(1, vec!["local look"]), (2, vec!["local look", "local /a"])] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&["/a", "/b"]);
            w.targets.push(target("local", "/q"));
            w.added_after.set(after);
            w.tick(d.path(), 1000).unwrap();
            // Nor is the next folder looked at.
            assert_eq!(w.calls(), calls);
            let (saved, latest) = (w.projects().unwrap(), latest(d.path()).unwrap());
            let last = names(&saved, &latest);
            let runs: Vec<_> = last.iter().filter_map(|(_, run)| *run).collect();
            if after == 1 {
                assert!(runs.is_empty());
                continue;
            }
            assert_eq!((runs.len(), runs[0].cleared.len()), (1, 1));
            assert_eq!(runs[0].outcome, Outcome::Failed);
            let why = "the projects in Yoke changed during the run";
            assert_eq!(runs[0].problem.as_deref(), Some(why));
        }
    }

    #[test]
    fn stop_during_a_removal_tells_the_script_to_end_and_believes_what_it_says_had_gone() {
        for (deaf, items, cleared, unconfirmed) in [
            (0, "[]", 0, None),
            (1, "[]", 0, None),
            (
                0,
                r#"[{"worktree":"/a","artifact":"node_modules","action":"skip","reason":"stopped"}]"#,
                0,
                None,
            ),
            (
                0,
                r#"[{"worktree":"/a","artifact":"node_modules","action":"removed"}]"#,
                1,
                None,
            ),
            (
                0,
                r#"[{"worktree":"/a","artifact":"node_modules","action":"error","reason":"partway"}]"#,
                0,
                Some("/a"),
            ),
        ] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&["/a", "/b"]);
            w.stop_during = true;
            w.deaf.set(deaf);
            w.answer = Some(Ok(format!(
                r#"{{"mode":"apply","items":{items},"failed":[],"ended":true}}"#
            )));
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls(), ["local look", "local /a"]);
            let run = run_of(d.path());
            assert_eq!(
                (run.outcome, run.cleared.len()),
                (Outcome::Stopped, cleared)
            );
            assert_eq!(run.unconfirmed.as_deref(), unconfirmed);
            // Taken up again at Resume, not a day later.
            assert!(due(Some(&run), 1001));
        }
    }

    #[test]
    fn a_run_stopped_after_a_removal_was_refused_is_logged_too() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a", "/b"]);
        w.answer = Some(Ok(
            r#"{"mode":"apply","items":[{"worktree":"/a","action":"skip","reason":"busy"}]}"#
                .into(),
        ));
        w.pause_after.set(2);
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(run_of(d.path()).outcome, Outcome::Stopped);
    }

    #[test]
    fn a_loop_started_beside_a_run_under_way_leaves_it_alone() {
        let d = tempfile::tempdir().unwrap();
        let w = fake(&["/a"]);
        let busy = Busy::default();
        let one = busy.one.lock().unwrap();
        tick(&busy, &w, d.path(), 1000, &|| false).unwrap();
        assert!(w.calls().is_empty());
        drop(one);
        tick(&busy, &w, d.path(), 1000, &|| false).unwrap();
        assert_eq!(w.calls().len(), 2);
    }

    #[test]
    fn a_checkout_that_cannot_be_checked_leaves_the_others_cleared_and_the_run_unfinished() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a"]);
        w.look = Some(Ok(r#"{"mode":"dry-run","items":[{"worktree":"/a","artifact":"node_modules","action":"would-remove"}],"failed":["acme/app: no answer"]}"#.into()));
        w.tick(d.path(), 1000).unwrap();
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Failed, 1));
        assert_eq!(run.problem.as_deref(), Some("acme/app: no answer"));
        assert_eq!(run.unconfirmed, None);
    }

    #[test]
    fn a_checkout_left_alone_for_another_project_is_said_not_read_as_nothing_to_clear() {
        for (left, said) in [("[]", false), (r#"["acme/app"]"#, true)] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&[]);
            let look = format!(r#"{{"mode":"dry-run","items":[],"left_alone":{left}}}"#);
            w.look = Some(Ok(look));
            w.tick(d.path(), 1000).unwrap();
            let run = run_of(d.path());
            assert_eq!((run.outcome, run.left_alone), (Outcome::Done, said));
        }
    }

    #[test]
    fn a_folder_that_could_not_be_checked_leaves_the_others_cleared_and_the_run_unfinished() {
        let unchecked = r#"{"worktree":"/a","artifact":"node_modules","action":"skip","reason":"no permission","unchecked":true}"#;
        let found = r#"{"worktree":"/b","artifact":"node_modules","action":"would-remove"}"#;
        // Nothing else to clear, which must not read as nothing to clear.
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&[]);
        w.look = Some(Ok(format!(r#"{{"mode":"dry-run","items":[{unchecked}]}}"#)));
        w.tick(d.path(), 1000).unwrap();
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Failed, 0));
        assert_eq!(run.problem.as_deref(), Some("/a: no permission"));
        assert_eq!(run.unconfirmed, None);
        // Beside one that can go.
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/b"]);
        w.look = Some(Ok(format!(
            r#"{{"mode":"dry-run","items":[{unchecked},{found}],"failed":["acme/app: no answer"]}}"#
        )));
        w.tick(d.path(), 1000).unwrap();
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Failed, 1));
        assert_eq!(
            run.problem.as_deref(),
            Some("acme/app: no answer; /a: no permission")
        );
        // Found by the look, and not checked again before its removal: the next one still goes.
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a", "/b"]);
        w.answer = Some(Ok(format!(r#"{{"mode":"apply","items":[{unchecked}]}}"#)));
        w.answer_for = Some("/a");
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["local look", "local /a", "local /b"]);
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Failed, 1));
        assert_eq!(run.problem.as_deref(), Some("/a: no permission"));
        assert_eq!(run.unconfirmed, None);
    }

    #[test]
    fn stop_before_or_during_the_look_removes_and_logs_nothing() {
        for after in [0, 1] {
            let d = tempfile::tempdir().unwrap();
            let w = fake(&["/a"]);
            w.pause_after.set(after);
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls().len(), after);
            assert!(!d.path().join(LOG).exists());
        }
    }

    #[test]
    fn a_removal_nobody_saw_end_is_named_and_ends_the_run() {
        for (answer, unconfirmed) in [
            (Err("timed out".to_string()), Some("/a")),
            (Ok("not a report".into()), Some("/a")),
            (Ok(r#"{"mode":"apply"}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[{"worktree":"/a","artifact":"node_modules","action":"deleted"}]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[{"worktree":"/a","artifact":"node_modules","action":"would-remove"}]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[{"worktree":"/b","artifact":"node_modules","action":"removed"}]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[{"worktree":"/a","artifact":"src","action":"removed"}]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"apply","items":[{"worktree":"/a","artifact":"src-tauri/target","action":"removed"}]}"#.into()), Some("/a")),
            (Ok(r#"{"mode":"dry-run","items":[]}"#.into()), Some("/a")),
            (
                Ok(r#"{"mode":"apply","items":[{"worktree":"/a","artifact":"node_modules","action":"error","reason":"disk"}]}"#.into()),
                Some("/a"),
            ),
            (
                Ok(r#"{"mode":"apply","items":[],"stopped":"the manifest can't be written"}"#.into()),
                None,
            ),
            (Ok(r#"{"mode":"refused","reason":"another cleanup is running"}"#.into()), None),
            (Ok(r#"{"mode":"apply","items":[],"failed":["acme/app: no answer"]}"#.into()), None),
        ] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&["/a", "/b"]);
            w.answer = Some(answer);
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls().len(), 2);
            let run = run_of(d.path());
            assert_eq!(run.outcome, Outcome::Failed);
            assert_eq!(run.unconfirmed.as_deref(), unconfirmed);
            assert!(run.problem.is_some() && run.cleared.is_empty());
        }
    }

    #[test]
    fn a_removal_yoke_lost_touch_with_is_told_to_end_once_its_mac_answers() {
        // Nobody would hear of a Stop pressed later, so it doesn't wait for one.
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a", "/b"]);
        w.targets = vec![target("box", "/p")];
        w.answer = Some(Err("connection closed".into()));
        w.deaf.set(1);
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["box look", "box /a"]);
        assert_eq!(w.told.borrow().len(), 1);
        assert!(w.told.borrow()[0].starts_with("box : > \"$HOME/.yoke/build-cleanup.stop-"));
        assert_eq!(run_of(d.path()).unconfirmed.as_deref(), Some("/a"));
    }

    #[test]
    fn a_removal_under_way_when_yoke_quit_is_told_to_end_at_the_next_launch() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a"]);
        w.targets = vec![target("box", "/p")];
        // Yoke quits while the removal runs: nothing after its first line is written.
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(unfinished(d.path(), 1000).unwrap().len(), 0);
        let log = fs::read_to_string(d.path().join(LOG)).unwrap();
        let first = log.lines().find(|l| l.contains("removing")).unwrap();
        let id = serde_json::from_str::<serde_json::Value>(first).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        fs::write(d.path().join(LOG), format!("{first}\n")).unwrap();

        let left = unfinished(d.path(), 1000 + 60).unwrap();
        w.deaf.set(1);
        end(left, &w, d.path());
        assert_eq!(
            w.told.borrow().as_slice(),
            [format!("box : > \"$HOME/.yoke/build-cleanup.stop-{id}\"\n")]
        );
        // Once told, a later launch leaves it.
        assert!(unfinished(d.path(), 1000 + 60).unwrap().is_empty());
        fs::write(d.path().join(LOG), format!("{first}\n")).unwrap();
        assert!(unfinished(d.path(), 1000 + DAY).unwrap().is_empty());
    }

    #[test]
    fn settings_name_the_worktree_yoke_quit_during_until_a_later_run() {
        // Its Mac was told at once, or Yoke stayed closed too long for that to matter.
        for launched in [1060, 1000 + 3 * DAY] {
            let d = tempfile::tempdir().unwrap();
            let path = d.path().join(LOG);
            let w = fake(&["/a", "/b"]);
            w.tick(d.path(), 1000).unwrap();
            // Yoke quits during the second removal: nothing after its first line is written.
            let log = fs::read_to_string(&path).unwrap();
            let at = log.rfind(r#"{"event":"removing""#).unwrap();
            let cut = at + log[at..].find('\n').unwrap() + 1;
            fs::write(&path, &log[..cut]).unwrap();
            let runs = || {
                shown(&Busy::default(), false, d.path(), &saved(&w.targets))
                    .unwrap()
                    .runs
            };
            assert_eq!(runs(), []);

            log_quit(d.path()).unwrap();
            end(unfinished(d.path(), launched).unwrap(), &w, d.path());
            let [run] = runs().try_into().unwrap();
            assert_eq!(run.unconfirmed.as_deref(), Some("/b"));
            assert_eq!((run.at, run.outcome), (1000, Outcome::Stopped));
            // The one that was seen to go still counts.
            assert_eq!(run.cleared, [cleared("/a", "node_modules")]);

            // Another launch adds nothing, whether or not that Mac was told.
            let before = fs::read_to_string(&path).unwrap();
            log_quit(d.path()).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), before);

            w.told.borrow_mut().clear();
            // The folder is due at once.
            w.tick(d.path(), launched).unwrap();
            let [run] = runs().try_into().unwrap();
            assert_eq!((run.unconfirmed, run.outcome), (None, Outcome::Done));
            log_quit(d.path()).unwrap();
            assert_eq!(runs()[0].outcome, Outcome::Done);
        }
    }

    #[test]
    fn a_quit_after_a_removal_was_seen_to_end_names_no_worktree() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join(LOG);
        fake(&["/a"]).tick(d.path(), 1000).unwrap();
        let log = fs::read_to_string(&path).unwrap();
        let run = log.rfind(r#"{"event":"run""#).unwrap();
        // One line from a Yoke that kept no run in it, too.
        let old =
            r#"{"event":"removing","at":9,"project":"App","host":"local","folders":[],"id":"x"}"#;
        fs::write(&path, format!("{old}\n{}", &log[..run])).unwrap();
        log_quit(d.path()).unwrap();
        assert!(latest(d.path()).unwrap().is_empty());
    }

    #[test]
    fn a_removal_lost_touch_with_is_known_after_a_restart_until_it_is_told() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a"]);
        w.answer = Some(Err("connection closed".into()));
        w.deaf.set(1);
        let (dir, seen) = (d.path().to_path_buf(), std::rc::Rc::new(Cell::new(0)));
        let s = seen.clone();
        w.on_tell = Some(Box::new(move || {
            s.set(s.get() + unfinished(&dir, 1000).unwrap().len())
        }));
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(seen.get(), 2);
        assert!(unfinished(d.path(), 1000).unwrap().is_empty());
    }

    #[test]
    fn a_mac_that_cannot_be_told_to_end_holds_up_no_other_and_no_log() {
        let d = tempfile::tempdir().unwrap();
        let busy = std::rc::Rc::new(Busy::default());
        let mut w = fake(&["/a"]);
        w.targets.push(target("box", "/p"));
        w.answer = Some(Err("connection closed".into()));
        w.deaf.set(3);
        let seen = std::rc::Rc::new(RefCell::new(Vec::new()));
        let (dir, b, s) = (d.path().to_path_buf(), busy.clone(), seen.clone());
        w.on_tell = Some(Box::new(move || {
            let free = b.one.try_lock().is_ok() && !b.running.load(Ordering::SeqCst);
            s.borrow_mut().push((latest(&dir).unwrap().len(), free));
        }));
        tick(&busy, &w, d.path(), 1000, &|| false).unwrap();
        assert_eq!(w.calls(), ["local look", "local /a", "box look", "box /a"]);
        // The first is logged before it is told, both are by the end, and another run could start.
        assert_eq!(
            seen.borrow().as_slice(),
            [(1, false), (2, true), (2, true), (2, true), (2, true)]
        );
        assert_eq!(w.told.borrow().len(), 2);
    }

    #[test]
    fn a_worktree_the_second_check_keeps_is_not_counted_as_cleared() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a"]);
        w.answer = Some(Ok(
            r#"{"mode":"apply","items":[{"worktree":"/a","action":"skip","reason":"work is not a closed task"}],"free_bytes":{"before":1,"after":1}}"#.into(),
        ));
        w.tick(d.path(), 1000).unwrap();
        let run = run_of(d.path());
        assert_eq!((run.outcome, run.cleared.len()), (Outcome::Done, 0));
    }

    #[test]
    fn a_look_that_says_what_no_look_can_say_removes_nothing() {
        for (artifact, action) in [
            ("node_modules", "removed"),
            ("node_modules", "error"),
            ("src", "would-remove"),
        ] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&["/a"]);
            let good = r#"{"worktree":"/a","artifact":"node_modules","action":"would-remove"}"#;
            w.look = Some(Ok(format!(
                r#"{{"mode":"dry-run","items":[{good},{{"worktree":"/a","artifact":"{artifact}","action":"{action}"}}]}}"#
            )));
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls(), ["local look"], "{artifact} {action}");
            let run = run_of(d.path());
            assert_eq!((run.outcome, run.cleared.len()), (Outcome::Failed, 0));
        }
    }

    #[test]
    fn a_refused_look_says_why_and_removes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&["/a"]);
        w.look = Some(Ok(r#"{"mode":"refused","reason":"no tracker"}"#.into()));
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["local look"]);
        assert_eq!(run_of(d.path()).problem.as_deref(), Some("no tracker"));
    }

    #[test]
    fn without_its_log_nothing_is_removed() {
        let d = tempfile::tempdir().unwrap();
        // A folder where the log goes: it can be neither read nor written.
        fs::create_dir(d.path().join(LOG)).unwrap();
        let w = fake(&["/a"]);
        assert!(w.tick(d.path(), 1000).is_err());
        assert!(w.calls().is_empty());
        // Readable but not writable: it looks, then stops before the first removal.
        let d = tempfile::tempdir().unwrap();
        let log = d.path().join(LOG);
        fs::write(&log, "").unwrap();
        let mut locked = fs::metadata(&log).unwrap().permissions();
        locked.set_readonly(true);
        fs::set_permissions(&log, locked).unwrap();
        assert!(w.tick(d.path(), 1000).is_err());
        assert_eq!(w.calls(), ["local look"]);
    }

    #[test]
    fn a_line_cut_off_by_a_crash_hides_no_later_run() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(LOG), r#"{"event":"run","at":9"#).unwrap();
        let w = fake(&[]);
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(run_of(d.path()).at, 1000);
    }

    #[test]
    fn it_runs_only_where_autonomy_lets_high_risk_work_go_without_asking() {
        use crate::risk::{Autonomy, Definitions, Level};
        let d = tempfile::tempdir().unwrap();
        let save = |level: Autonomy, act: Option<Level>| {
            let saved = Definitions {
                autonomy: Some(level),
                ask_before_merging_at: level.merge_threshold(),
                ask_before_acting_at: act,
                ..Default::default()
            };
            fs::write(
                d.path().join("risk-levels.json"),
                serde_json::to_vec(&saved).unwrap(),
            )
            .unwrap();
        };
        // Nothing chosen yet.
        assert_eq!(pause(false, d.path()), Some(Pause::Autonomy));
        for level in Autonomy::ALL {
            save(level, None);
            let runs = matches!(level, Autonomy::Senior | Autonomy::Yolo);
            assert_eq!(pause(false, d.path()).is_none(), runs, "{level:?}");
            assert_eq!(pause(true, d.path()), Some(Pause::Stopped));
        }
        save(Autonomy::Yolo, Some(Level::High));
        assert_eq!(pause(false, d.path()), Some(Pause::Autonomy));
        fs::write(d.path().join("risk-levels.json"), "{").unwrap();
        assert_eq!(pause(false, d.path()), Some(Pause::UnreadableAutonomy));
    }

    /// The first lines of a stand-in python3: which folders are the same one is told by the real one.
    fn stand_in() -> String {
        let real = std::process::Command::new("python3")
            .args(["-c", "import sys; print(sys.executable)"])
            .output()
            .unwrap();
        let real = String::from_utf8(real.stdout).unwrap();
        format!(
            "#!/bin/sh\ncase \"$*\" in *--places*) exec {} \"$@\" ;; esac\n",
            sh_quote(real.trim())
        )
    }

    /// A stand-in python3 that keeps what it was given and answers a look that found nothing.
    fn python(rig: &Rig) {
        let bin = rig.dir.path().join(".local/bin");
        fs::create_dir_all(&bin).unwrap();
        let py = bin.join("python3");
        let keeps = r#"printf '%s\n' "$*" >> "$HOME/py-args"
cat > "$HOME/py-script"
echo '{"mode":"dry-run","items":[]}'
"#;
        fs::write(&py, stand_in() + keeps).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&py, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn each_mac_runs_the_apps_own_script_for_its_project() {
        for host in ["local", "box"] {
            let rig = Rig::new();
            python(&rig);
            rig.project(host, "blue", "/it's here");
            let live = Live(&rig.bridge);
            let dir = rig.dir.path().join("log");
            tick(&Busy::default(), &live, &dir, 1000, &|| false).unwrap();
            let run = run_of(&dir);
            assert_eq!((run.outcome, run.problem), (Outcome::Done, None), "{host}");
            assert_eq!(
                fs::read_to_string(rig.dir.path().join("py-args")).unwrap(),
                format!(
                    "-I - --project /it's here --manifest {}/.yoke/build-cleanup.jsonl --swarm blue\n",
                    rig.dir.path().display()
                )
            );
            assert_eq!(
                fs::read_to_string(rig.dir.path().join("py-script"))
                    .unwrap()
                    .trim_end(),
                SCRIPT.trim_end()
            );
        }
    }

    #[test]
    fn a_folder_saved_in_several_ways_is_looked_at_once_for_every_swarm_there() {
        let rig = Rig::new();
        python(&rig);
        let one = rig.dir.path().join("one");
        fs::create_dir(&one).unwrap();
        let link = rig.dir.path().join("link");
        std::os::unix::fs::symlink(&one, &link).unwrap();
        let (one, link) = (one.to_str().unwrap(), link.to_str().unwrap());
        rig.project("local", "blue", one);
        rig.project("local", "red", &format!("{one}/"));
        rig.project("local", "green", link);
        // The rig's other Mac is this one under another name.
        rig.project("box", "gold", one);
        let dir = rig.dir.path().join("log");
        tick(&Busy::default(), &Live(&rig.bridge), &dir, 1000, &|| false).unwrap();
        let asked = fs::read_to_string(rig.dir.path().join("py-args")).unwrap();
        let swarms: Vec<_> = asked
            .lines()
            .map(|l| l.split_once(" --swarm ").unwrap().1)
            .collect();
        assert_eq!(swarms, ["blue --swarm red --swarm green --swarm gold"]);
    }

    /// A stand-in python3 whose look finds one folder and whose removal waits to be told to end.
    fn waiting_python(rig: &Rig) {
        python(rig);
        fs::write(
            rig.dir.path().join(".local/bin/python3"),
            stand_in()
                + r#"cat > /dev/null
case "$*" in *--apply*) ;; *)
  echo '{"mode":"dry-run","items":[{"worktree":"/w","artifact":"node_modules","action":"would-remove"}]}'; exit ;;
esac
for a; do [ "$before" != --stop-file ] || file=$a; before=$a; done
: > "$HOME/removing"
n=0
while [ ! -e "$file" ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n + 1)); done
[ -e "$file" ] || { echo '{"mode":"apply","items":[{"worktree":"/w","artifact":"node_modules","action":"removed"}]}'; exit; }
echo '{"mode":"apply","items":[{"worktree":"/w","artifact":"node_modules","action":"skip"}],"ended":true}'
"#,
        )
        .unwrap();
    }

    #[test]
    fn stop_reaches_a_removal_on_this_mac_and_on_another() {
        for host in ["local", "box"] {
            let rig = Rig::new();
            waiting_python(&rig);
            fs::create_dir_all(rig.dir.path().join(".yoke")).unwrap();
            rig.project(host, "", "/p");
            let dir = rig.dir.path().join("log");
            let removing = rig.dir.path().join("removing");
            tick(&Busy::default(), &Live(&rig.bridge), &dir, 1000, &|| {
                removing.exists()
            })
            .unwrap();
            let run = run_of(&dir);
            assert_eq!(
                (run.outcome, run.problem),
                (Outcome::Stopped, None),
                "{host}"
            );
            assert!(run.cleared.is_empty() && run.unconfirmed.is_none());
        }
    }

    #[test]
    fn a_first_run_under_way_is_said_to_be() {
        struct Asks<'a>(Fake, &'a Busy, &'a Path, RefCell<Vec<bool>>);
        impl World for Asks<'_> {
            fn projects(&self) -> Result<Vec<Saved>> {
                self.0.projects()
            }
            fn run(
                &self,
                host: &str,
                script: &str,
                timeout: Duration,
                cancelled: &dyn Fn() -> bool,
            ) -> Result<Option<Output>> {
                let now = shown(self.1, false, self.2, &saved(&self.0.targets)).unwrap();
                if !script.contains(" --places ") {
                    self.3.borrow_mut().push(now.running && now.runs.is_empty());
                }
                self.0.run(host, script, timeout, cancelled)
            }
            fn tell(&self, host: &str, script: &str) -> Result<()> {
                self.0.tell(host, script)
            }
        }
        let d = tempfile::tempdir().unwrap();
        let busy = Busy::default();
        let w = Asks(fake(&["/a"]), &busy, d.path(), RefCell::default());
        let running = || {
            shown(&busy, false, d.path(), &saved(&w.0.targets))
                .unwrap()
                .running
        };
        assert!(!running());
        tick(&busy, &w, d.path(), 1000, &|| false).unwrap();
        assert_eq!(w.3.borrow().as_slice(), [true, true]);
        assert!(!running());
    }

    #[test]
    fn stop_ends_a_look_under_way() {
        for host in ["local", "box"] {
            let rig = Rig::new();
            if host == "box" {
                rig.start_scripts();
            }
            let began = std::time::Instant::now();
            let got = rig
                .bridge
                .run_script_until(host, "exec sleep 30\n", LOOK, &|| {
                    began.elapsed() > Duration::from_millis(300)
                })
                .unwrap();
            assert!(got.is_none());
            assert!(began.elapsed() < Duration::from_secs(20), "{host}");
        }
    }

    #[test]
    fn a_shared_folder_is_one_target_and_settings_show_only_folders_still_there() {
        let rig = Rig::new();
        python(&rig);
        rig.project("local", "blue", "/one");
        rig.project("local", "blue", "/one");
        rig.project("local", "", "/one");
        rig.project("local", "it's red", "/one");
        rig.project("box", "", "/one");
        // The same folder, spelled another way.
        rig.project("box", "", "/One");
        rig.project("box", "", "");
        let live = Live(&rig.bridge);
        let projects = live.projects().unwrap();
        let sorted = |saved: &[Saved]| sort_out(&live, saved, &|| false).unwrap();
        let groups = sorted(&projects);
        let at: Vec<_> = groups
            .iter()
            .map(|g| (g.target.host.as_str(), g.target.folder.as_str()))
            .collect();
        assert_eq!(at, [("local", "/one"), ("box", "/one")]);
        assert!(groups.iter().all(|g| g.beads && g.doubt.is_none()));
        // Every swarm there is asked, since any one's agents may be at work in it.
        let targets: Vec<_> = groups.into_iter().map(|g| g.target).collect();
        assert_eq!(targets[0].swarms, ["blue", "", "it's red"]);
        assert!(
            script(&targets[0], None).contains(r" --swarm blue --swarm '' --swarm 'it'\''s red' ")
        );
        assert!(!script(&targets[1], None)
            .split("<<")
            .next()
            .unwrap()
            .contains("--swarm"));
        // One project there whose tasks aren't in bd leaves the folder out, for the others too.
        let plan = crate::storage::Plan {
            tasks: crate::storage::Tasks::Linear,
            ..Default::default()
        };
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: "red".into(),
        };
        let store = rig.bridge.store();
        store
            .add_with_storage(crate::store::new_id(), "Red", "/ONE", kitchen, plan)
            .unwrap();
        let left = sorted(&live.projects().unwrap());
        let beads: Vec<_> = left.iter().map(|g| g.beads).collect();
        assert_eq!(beads, [false, true]);
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&[]);
        w.targets = vec![target("local", "/one"), target("local", "/gone")];
        w.tick(d.path(), 1000).unwrap();
        let settings = |saved: &[Saved]| shown(&Busy::default(), true, d.path(), saved).unwrap();
        let shown = settings(&projects);
        assert_eq!(shown.pause, Some(Pause::Stopped));
        assert_eq!((shown.folders, shown.runs.len()), (2, 1));
        let shown = settings(&live.projects().unwrap());
        assert_eq!((shown.folders, shown.runs.len()), (1, 0));
    }

    #[test]
    fn a_run_is_told_of_the_other_projects_on_its_mac() {
        let mut w = fake(&[]);
        let mut in_linear = target("local", "/linear");
        in_linear.swarms = vec!["linear".into()];
        let mut gone = target("local", "/gone");
        gone.swarms = vec!["linear".into()];
        let mut asleep_in_linear = target("asleep", "/asleep linear");
        asleep_in_linear.swarms = vec!["linear".into()];
        let mut on_studio = target("studio", "/studio");
        on_studio.swarms = vec!["linear".into()];
        w.targets = vec![
            target("local", "/p"),
            target("local", "/bd"),
            in_linear,
            gone,
            target("other-login", "/login"),
            target("asleep", "/asleep"),
            asleep_in_linear,
            target("asleep", "/not here"),
            target("no-python", "/another mac's"),
            on_studio,
        ];
        w.here = Some(|host| {
            let there = [
                ("/p", Some("1")),
                ("/bd", Some("2")),
                ("/linear", Some("3")),
                ("/gone", None),
                ("/login", Some("4")),
                ("/asleep", Some("5")),
                ("/asleep linear", Some("8")),
                ("/not here", None),
                ("/another mac's", Some("6")),
                ("/studio", Some("7")),
            ];
            match host {
                "local" => Ok(places("m1", 501, &there, &[])),
                "other-login" => Ok(places("m1", 502, &there, &[])),
                "studio" => Ok(places("m2", 501, &there, &[])),
                "no-python" => Ok("\"IOPlatformUUID\" = \"m3\"".into()),
                _ => Err("asleep".into()),
            }
        });
        let groups = sort_out(&w, &saved(&w.targets), &|| false).unwrap();
        let one = &groups[0].target;
        assert_eq!(one.folder, "/p");
        assert_eq!(one.elsewhere, ["/gone", "/linear"]);
        assert_eq!(
            one.unsure,
            ["/asleep", "/asleep linear", "/login", "/not here"]
        );
        assert_eq!(one.beside, ["/bd"]);
        // The removal is told as the look is.
        let removal = Removal {
            worktree: "/p/wt/a",
            folders: &[],
            id: "x",
        };
        for only in [None, Some(removal)] {
            let said = script(one, only);
            let said = said.split("<<").next().unwrap();
            let told =
                " --elsewhere /gone --elsewhere /linear --unsure /asleep --unsure '/asleep linear' --unsure /login --unsure '/not here' --beside /bd ";
            assert!(said.contains(told), "{said}");
        }
    }

    #[test]
    fn folders_missing_when_the_macs_are_asked_are_each_told_to_the_others() {
        let mut w = fake(&[]);
        w.targets = vec![
            target("local", "/disk/p"),
            target("local", "/disk/bd"),
            target("this-mac", "/disk/p"),
            target("local", "/locked"),
        ];
        w.here = Some(|_| {
            Ok(places(
                "m1",
                501,
                &[("/disk/p", None), ("/disk/bd", None)],
                &["/locked"],
            ))
        });
        let groups = sort_out(&w, &saved(&w.targets), &|| false).unwrap();
        let told: Vec<_> = groups
            .iter()
            .map(|g| (g.target.folder.as_str(), g.target.beside.join(" ")))
            .collect();
        // Never the folder itself, though that Mac goes by two names.
        assert_eq!(
            told,
            [
                ("/disk/p", "/disk/bd /locked".to_string()),
                ("/disk/bd", "/disk/p /locked".to_string()),
                ("/disk/p", "/disk/bd /locked".to_string()),
                ("/locked", "/disk/bd /disk/p".to_string()),
            ]
        );
    }

    /// Two names of one folder on this Mac.
    fn two_names() -> Fake {
        let mut w = fake(&[]);
        w.targets = vec![target("local", "/one"), target("local", "/link")];
        w.here = Some(|_| {
            Ok(places(
                "m1",
                501,
                &[("/one", Some("7")), ("/link", Some("7"))],
                &[],
            ))
        });
        w
    }

    #[test]
    fn a_folder_with_two_names_runs_once_a_day_and_is_one_line_in_settings() {
        let d = tempfile::tempdir().unwrap();
        let w = two_names();
        let settings = || shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
        w.tick(d.path(), 1000).unwrap();
        w.tick(d.path(), 1000 + DAY - 1).unwrap();
        assert_eq!(w.calls(), ["local look"]);
        // No Mac is asked about its folders while nothing is due.
        assert_eq!(w.placed.get(), 1);
        assert_eq!((settings().folders, settings().runs.len()), (1, 1));
        w.tick(d.path(), 1000 + DAY).unwrap();
        assert_eq!(w.calls().len(), 2);
    }

    /// `/v/App` and `/v/app` on this Mac, whose disk says what each leads to.
    fn two_cases(app: Option<&'static str>, lower: Option<&'static str>) -> Fake {
        let mut w = fake(&[]);
        w.targets = vec![target("local", "/v/App"), target("local", "/v/app")];
        w.here = Some(match (app, lower) {
            (Some("7"), Some("7")) => |_| {
                Ok(places(
                    "m1",
                    501,
                    &[("/v/App", Some("7")), ("/v/app", Some("7"))],
                    &[],
                ))
            },
            (Some("7"), Some("8")) => |_| {
                Ok(places(
                    "m1",
                    501,
                    &[("/v/App", Some("7")), ("/v/app", Some("8"))],
                    &[],
                ))
            },
            _ => |_| {
                Ok(places(
                    "m1",
                    501,
                    &[("/v/App", None), ("/v/app", None)],
                    &[],
                ))
            },
        });
        w
    }

    #[test]
    fn two_folders_that_differ_only_in_letter_case_are_two_lines_in_settings() {
        let d = tempfile::tempdir().unwrap();
        let w = two_cases(Some("7"), Some("8"));
        w.tick(d.path(), 1000).unwrap();
        w.tick(d.path(), 1000 + DAY - 1).unwrap();
        assert_eq!(w.calls(), ["local look", "local look"]);
        let shown = shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
        let folders: Vec<_> = shown.runs.iter().map(|r| r.folder.as_str()).collect();
        assert_eq!((shown.folders, folders), (2, vec!["/v/App", "/v/app"]));
    }

    #[test]
    fn one_folder_saved_in_two_letter_cases_is_one_line_in_settings() {
        // On the disk, or not there when the Mac was asked.
        for (n, leads_to) in [Some("7"), None].into_iter().enumerate() {
            let d = tempfile::tempdir().unwrap();
            let w = two_cases(leads_to, leads_to);
            let settings = || shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
            assert_eq!((settings().folders, settings().runs.len()), (1, 0), "{n}");
            w.tick(d.path(), 1000).unwrap();
            w.tick(d.path(), 1000 + DAY - 1).unwrap();
            assert_eq!(w.calls(), ["local look"], "{n}");
            assert_eq!((settings().folders, settings().runs.len()), (1, 1), "{n}");
        }
    }

    #[test]
    fn a_second_letter_case_added_after_a_run_is_looked_at_and_counts_once_it_has_run() {
        let d = tempfile::tempdir().unwrap();
        let mut w = two_cases(Some("7"), Some("8"));
        let lower = w.targets.pop().unwrap();
        w.tick(d.path(), 1000).unwrap();
        w.targets.push(lower);
        let settings = || shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
        assert_eq!((settings().folders, settings().runs.len()), (1, 1));
        w.tick(d.path(), 1001).unwrap();
        assert_eq!(w.calls().len(), 2);
        assert_eq!((settings().folders, settings().runs.len()), (2, 2));
    }

    #[test]
    fn tasks_outside_bd_leave_out_the_other_letter_case_only_where_it_is_the_same_folder() {
        for (lower, folders, left_out) in [("7", 0, vec!["App"]), ("8", 1, vec![])] {
            let d = tempfile::tempdir().unwrap();
            let mut w = two_cases(Some("7"), Some(lower));
            w.targets[1].swarms = vec!["linear".into()];
            let settings = || shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
            // Nothing has told them apart yet.
            assert_eq!(
                (settings().folders, settings().left_out),
                (0, vec!["App".to_string()])
            );
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls().len(), folders, "{lower}");
            assert_eq!(
                (settings().folders, settings().runs.len()),
                (folders, folders),
                "{lower}"
            );
            assert_eq!(settings().left_out, left_out, "{lower}");
        }
    }

    #[test]
    fn one_name_with_tasks_outside_bd_leaves_the_folder_out_until_it_goes() {
        let d = tempfile::tempdir().unwrap();
        let mut w = two_names();
        w.targets[1].swarms = vec!["linear".into()];
        let settings =
            |w: &Fake| shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
        w.tick(d.path(), 1000).unwrap();
        w.tick(d.path(), 1001).unwrap();
        assert!(w.calls().is_empty());
        assert_eq!(w.placed.get(), 1);
        assert_eq!((settings(&w).folders, settings(&w).runs.len()), (0, 0));
        assert_eq!(settings(&w).left_out, ["App"]);
        w.targets.pop();
        assert!(settings(&w).left_out.is_empty());
        // Saved under the very same name by both, it is never looked at, and still said.
        let mut one = saved(&w.targets);
        one.push(Saved {
            project: "Garden".into(),
            beads: false,
            ..one[0].clone()
        });
        let same = shown(&Busy::default(), false, d.path(), &one).unwrap();
        assert_eq!((same.folders, same.left_out), (0, vec!["App".to_string()]));
        assert_eq!((settings(&w).folders, settings(&w).runs.len()), (1, 0));
        w.tick(d.path(), 1002).unwrap();
        assert_eq!(w.calls(), ["local look"]);
    }

    #[test]
    fn a_folder_that_may_be_another_projects_too_is_not_looked_at() {
        type Here = fn(&str) -> Result<String>;
        /// What each Mac says, the calls made then, and each run's problem.
        type Case = (
            Here,
            &'static [&'static str],
            &'static [Option<&'static str>],
        );
        let here: [Case; 6] = [
            // Another Mac with a folder of the same name.
            (
                |host| Ok(places(host, 501, &[("/p", Some("7")), ("/q", None)], &[])),
                &["local look", "studio look"],
                &[None, None],
            ),
            // One that doesn't answer could be this one, and its folder is this one here.
            (
                |host| match host {
                    "local" => Ok(places(
                        "m1",
                        501,
                        &[("/p", Some("7")), ("/q", Some("7"))],
                        &[],
                    )),
                    _ => Err("asleep".into()),
                },
                &[],
                &[
                    Some("it can't be told whether App on studio uses this folder too: asleep"),
                    Some("asleep"),
                ],
            ),
            // Its folder is another here.
            (
                |host| match host {
                    "local" => Ok(places(
                        "m1",
                        501,
                        &[("/p", Some("7")), ("/q", Some("8"))],
                        &[],
                    )),
                    _ => Err("asleep".into()),
                },
                &["local look"],
                &[None, Some("asleep")],
            ),
            // Its folder can't be told of here.
            (
                |host| match host {
                    "local" => Ok(places("m1", 501, &[("/p", Some("7"))], &["/q"])),
                    _ => Err("asleep".into()),
                },
                &[],
                &[
                    Some("it can't be told whether App on studio uses this folder too: asleep"),
                    Some("asleep"),
                ],
            ),
            // The same Mac under another login, whose swarm can't be asked from here.
            (
                |host| {
                    let folders = [("/p", Some("7")), ("/q", Some("7"))];
                    Ok(places("m1", host.len() as u64, &folders, &[]))
                },
                &[],
                &[Some(
                    "projects under two logins of that Mac use this folder",
                )],
            ),
            // An answer that leaves a folder out.
            (
                |_| Ok(places("m1", 501, &[("/p", Some("7"))], &[])),
                &[],
                &[
                    Some("the check's report makes no sense"),
                    Some("the check's report makes no sense"),
                ],
            ),
        ];
        for (n, (here, calls, problems)) in here.into_iter().enumerate() {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&[]);
            let folder = if n == 0 { "/p" } else { "/q" };
            w.targets = vec![target("local", "/p"), target("studio", folder)];
            w.here = Some(here);
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls(), calls, "{n}");
            let shown = shown(&Busy::default(), false, d.path(), &saved(&w.targets))
                .unwrap()
                .runs;
            let said: Vec<_> = shown.iter().map(|r| r.problem.as_deref()).collect();
            assert_eq!(said, problems, "{n}");
            // One that waits for a Mac to answer is tried again as soon as any failed run.
            assert!(shown
                .iter()
                .all(|r| r.problem.is_none() || due(Some(r), 1000 + RETRY)));
        }
    }

    #[test]
    fn a_mac_that_doesnt_answer_may_be_this_one_whatever_it_said_before() {
        let d = tempfile::tempdir().unwrap();
        let looks = |here: fn(&str) -> Result<String>, now: i64| {
            let mut w = fake(&["/a"]);
            w.targets = vec![target("local", "/p"), target("studio", "/p")];
            w.here = Some(here);
            w.tick(d.path(), now).unwrap();
            w.calls().contains(&"local /a".to_string())
        };
        // Another Mac says so, and Yoke clears the folder here.
        assert!(looks(
            |host| Ok(places(host, 501, &[("/p", Some("7"))], &[])),
            1000
        ));
        // Its name may lead to this Mac since.
        assert!(!looks(
            |host| match host {
                "local" => Ok(places("local", 501, &[("/p", Some("7"))], &[])),
                _ => Err("asleep".into()),
            },
            1000 + DAY
        ));
    }

    #[test]
    fn two_names_that_differ_only_in_case_can_be_two_macs() {
        let d = tempfile::tempdir().unwrap();
        let mut w = fake(&[]);
        w.targets = vec![target("Mini", "/p"), target("mini", "/p")];
        w.here = Some(|host| match host {
            "Mini" => Ok(places(host, 501, &[("/p", Some("7"))], &[])),
            _ => Ok(places(host, 502, &[("/p", Some("8"))], &[])),
        });
        w.tick(d.path(), 1000).unwrap();
        assert_eq!(w.calls(), ["Mini look", "mini look"]);
        let shown = shown(&Busy::default(), false, d.path(), &saved(&w.targets)).unwrap();
        assert_eq!((shown.folders, shown.runs.len()), (2, 2));
    }

    /// Why `scripts/worktree-cleanup.py` writes whole characters only.
    #[test]
    fn a_report_with_half_a_character_in_it_is_no_report() {
        let reads = |failed: &str| {
            let stdout = format!(r#"{{"mode": "dry-run", "items": [], "failed": ["{failed}"]}}"#);
            serde_json::from_str::<Report>(&stdout).is_ok()
        };
        assert!(!reads(r"/gone/\udcff"));
        assert!(reads("/gone/?"));
    }

    #[test]
    fn a_mac_with_no_python_holds_up_only_its_own_folder() {
        for (mac, calls) in [("other", &["local look"][..]), ("local", &[])] {
            let d = tempfile::tempdir().unwrap();
            let mut w = fake(&[]);
            w.targets = vec![target("local", "/p"), target("studio", "/p")];
            w.here = Some(if mac == "other" {
                |host| match host {
                    "local" => Ok(places("local", 501, &[("/p", Some("7"))], &[])),
                    _ => Ok("  \"IOPlatformUUID\" = \"other\"\n".into()),
                }
            } else {
                |host| match host {
                    "local" => Ok(places("local", 501, &[("/p", Some("7"))], &[])),
                    _ => Ok("  \"IOPlatformUUID\" = \"local\"\n".into()),
                }
            });
            w.tick(d.path(), 1000).unwrap();
            assert_eq!(w.calls(), calls, "{mac}");
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn a_real_mac_with_no_python_says_which_one_it_is() {
        let script = format!("command() {{ return 1; }}\n{}", send("--places /"));
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .output()
            .unwrap();
        let out = Output {
            code: out.status.code(),
            stdout: String::from_utf8(out.stdout).unwrap(),
            stderr: String::new(),
        };
        assert_eq!(out.code, Some(NO_PYTHON));
        assert_eq!(hardware(&out).map(str::len), Some(36), "{}", out.stdout);
    }
}
