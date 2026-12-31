//! Which agent session made each commit of a project's pull requests
//! (docs/superpowers/specs/2026-12-25-commit-sessions-design.md). Once an hour, while the host has
//! it on in Settings (`Config::commit_sessions`), Yoke reads the pull requests from GitHub, looks
//! through this Mac's Claude Code and Codex conversations for their commits, and keeps one line per
//! commit in `commits/<project>.jsonl`: ids, times and agents' names, never what was said. Turning
//! the switch off deletes them. With "Also on my other Macs" ticked under it
//! (`Config::commit_sessions_others`), the same look runs on each of the person's other Macs with
//! agents, over SSH ([`elsewhere`]), and each gets a line of its own. An agent can write to its own conversation, so this is for people to
//! read: nothing may use it to allow or refuse anything.

use crate::bridge::KitchenBridge;
use crate::pull_requests::ship_board::{Commit, PullCommits};
use crate::store::{Project, LOCAL};
use search::{Conversation, Want};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

pub mod elsewhere;
pub mod search;

pub use crate::agent_sessions::Kind;

/// The folder of the lines, in Yoke's data folder.
pub const DIR: &str = "commits";
/// Seconds between looks.
const EVERY: u64 = 60 * 60;
/// How long after it merged a pull request's commits are still looked for, in seconds.
const MERGED_WITHIN: u64 = 30 * 24 * 60 * 60;
/// How far GitHub's clock and this Mac's may be apart, in seconds.
const CLOCKS_APART: u64 = 10 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cli {
    Claude,
    Codex,
}

/// How a session was found: by the commit's link, or by its time and subject.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum How {
    Link,
    Time,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub cli: Cli,
    pub session: String,
    /// The agent that had this session when Yoke looked; none when neither its swarm nor this
    /// Mac's node knew it.
    pub agent: Option<String>,
    pub how: How,
}

/// What one look for one commit on one Mac found. Written once and never changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Line {
    pub v: u8,
    pub commit: String,
    pub pr: u64,
    /// The commit's author time in Unix seconds.
    pub at: u64,
    /// The Mac looked on: none for the host's.
    pub mac: Option<String>,
    /// The ids of its links that led to no session there.
    pub missing: Vec<String>,
    /// The ids of its links that led to one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub found: Vec<String>,
    /// The commit a rebase replaced with this one, when this line took what its line had.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub sessions: Vec<Session>,
}

/// How much is known of a commit from all its lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Known {
    Yes,
    /// A Mac that could have made it has no line for it.
    NotChecked,
    No,
}

/// What a commit is shown as, from its `lines`. `others` are the project's other Macs with agents
/// that could have a line for it ([`expected`]).
pub fn shown(lines: &[&Line], others: &[String]) -> (Vec<Session>, Known) {
    let mut linked: Vec<Session> = vec![];
    let mut timed: Vec<Session> = vec![];
    for s in lines.iter().flat_map(|l| &l.sessions) {
        let to = match s.how {
            How::Link => &mut linked,
            How::Time => &mut timed,
        };
        if !to.iter().any(|t| same(t, s)) {
            to.push(s.clone());
        }
    }
    // Two that match by time are as good as none, on two Macs as on one.
    if timed.len() > 1 {
        timed.clear();
    }
    timed.retain(|t| !linked.iter().any(|l| same(l, t)));
    let missing = (lines.first().into_iter().flat_map(|l| &l.missing))
        .any(|id| lines.iter().all(|l| l.missing.contains(id)));
    let everywhere = lines.iter().any(|l| l.mac.is_none())
        && others
            .iter()
            .all(|m| lines.iter().any(|l| l.mac.as_ref() == Some(m)));
    let by_time = !timed.is_empty();
    linked.extend(timed);
    let known = if !linked.is_empty() && !missing && (!by_time || everywhere) {
        Known::Yes
    } else if !everywhere {
        Known::NotChecked
    } else {
        Known::No
    };
    (linked, known)
}

fn same(a: &Session, b: &Session) -> bool {
    a.cli == b.cli && a.session == b.session
}

fn file(data: &Path, project: &str) -> PathBuf {
    data.join(DIR).join(format!("{project}.jsonl"))
}

/// The lines kept for a project. One that was cut off while it was written is passed over.
pub fn lines(data: &Path, project: &str) -> io::Result<Vec<Line>> {
    match std::fs::read(file(data, project)) {
        Ok(all) => Ok(all
            .split(|b| *b == b'\n')
            .filter_map(|l| serde_json::from_slice(l).ok())
            .filter(|l: &Line| l.v == 1)
            .collect()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(e),
    }
}

/// Those of `others`, the project's other Macs with agents, that could have a line for `commit`,
/// from all the project's lines in the order they were written. A Mac's first look takes every
/// commit still looked for, so one it left out that had a line by then was too old for it: a Mac
/// added later doesn't turn that one back to "not checked".
pub fn expected(all: &[Line], others: &[String], commit: &str) -> Vec<String> {
    let had = all.iter().position(|l| l.commit == commit);
    let could = |mac: &&String| {
        let mut of = all
            .iter()
            .enumerate()
            .filter(|(_, l)| l.mac.as_ref() == Some(*mac));
        let Some((first, _)) = of.next() else {
            return true;
        };
        had.is_none_or(|had| first <= had)
            || all
                .iter()
                .any(|l| l.commit == commit && l.mac.as_ref() == Some(*mac))
    };
    others.iter().filter(could).cloned().collect()
}

/// The other Macs whose agents are `project`'s, as its agents panel lists them (`otherMacs` in
/// `src/components/remoteAgents.ts`): its own when it is on one, and each kept as an agent.
pub fn other_macs(projects: &[Project], project: &Project) -> Vec<String> {
    let macs: BTreeSet<&String> = (projects.iter())
        .filter(|p| p.is_remote_agent() || (p.id == project.id && !p.is_local()))
        .map(|p| &p.kitchen.host)
        .collect();
    macs.into_iter().cloned().collect()
}

/// Held only while lines are written or deleted, never during a look.
static WRITE: Mutex<()> = Mutex::new(());

fn append(data: &Path, project: &str, new: &[Line]) -> io::Result<()> {
    let path = file(data, project);
    std::fs::create_dir_all(data.join(DIR))?;
    // A line cut off earlier must not swallow the next one.
    let torn = match std::fs::read(&path) {
        Ok(all) => all.last().is_some_and(|b| *b != b'\n'),
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => return Err(e),
    };
    let mut text = String::from(if torn { "\n" } else { "" });
    for l in new {
        text += &serde_json::to_string(l)?;
        text.push('\n');
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?
        .write_all(text.as_bytes())
}

fn gone(done: io::Result<()>) -> io::Result<()> {
    match done {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// How often the switch was turned off, so a look that was under way then ends even when it was
/// turned on again since. Counted under [`WRITE`].
static FORGOTTEN: AtomicU64 = AtomicU64::new(0);

pub fn forgotten() -> u64 {
    FORGOTTEN.load(Ordering::Relaxed)
}

/// Deletes what was kept, as turning the switch off does.
pub fn forget(data: &Path) -> io::Result<()> {
    let _one = WRITE.lock().unwrap_or_else(PoisonError::into_inner);
    FORGOTTEN.fetch_add(1, Ordering::Relaxed);
    gone(std::fs::remove_dir_all(data.join(DIR)))
}

/// [`FORGOTTEN`], for the other Macs alone.
static OTHERS_FORGOTTEN: AtomicU64 = AtomicU64::new(0);

pub fn others_forgotten() -> u64 {
    OTHERS_FORGOTTEN.load(Ordering::Relaxed)
}

/// Deletes the lines of the other Macs, as unticking them does.
pub fn forget_others(data: &Path) -> io::Result<()> {
    let _one = WRITE.lock().unwrap_or_else(PoisonError::into_inner);
    OTHERS_FORGOTTEN.fetch_add(1, Ordering::Relaxed);
    let files = match std::fs::read_dir(data.join(DIR)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        files => files?,
    };
    for entry in files {
        let path = entry?.path();
        if path.extension().is_none_or(|e| e != "jsonl") {
            continue;
        }
        let all = std::fs::read(&path)?;
        let here = |l: &&[u8]| serde_json::from_slice::<Value>(l).is_ok_and(|l| l["mac"].is_null());
        let mut left: Vec<u8> = vec![];
        for l in all.split(|b| *b == b'\n').filter(here) {
            left.extend(l);
            left.push(b'\n');
        }
        if left != all {
            let new = path.with_extension("new");
            std::fs::write(&new, left)?;
            std::fs::rename(&new, &path)?;
        }
    }
    Ok(())
}

/// Deletes what was kept of one project.
pub fn forget_project(data: &Path, project: &str) -> io::Result<()> {
    let _one = WRITE.lock().unwrap_or_else(PoisonError::into_inner);
    gone(std::fs::remove_file(file(data, project)))
}

/// Why a project's agents couldn't be listed.
#[derive(Debug, Clone, PartialEq)]
pub enum NoAgents {
    /// Its swarm runs a Kitchen that doesn't say each agent's session.
    OldKitchen,
    Unread(String),
}

/// The agents of a project on one Mac by their session.
pub type Agents = HashMap<String, String>;

/// What a look asks of the app.
pub struct World<'a> {
    pub data: &'a Path,
    pub homes: Homes,
    /// The pull requests' commits: of those merged since the first time and, when the second is
    /// given, updated since then, in Unix seconds; and whether all of them were read.
    #[allow(clippy::type_complexity)]
    pub pulls: &'a dyn Fn(&str, u64, Option<u64>) -> Result<(Vec<PullCommits>, bool), String>,
    /// The agents of a project on a Mac: none for this one.
    pub agents: AgentsOn<'a>,
    /// Whether the switch is on and nothing is stopped.
    pub go: &'a (dyn Fn() -> bool + Sync),
    /// The other Macs with agents of a project.
    pub macs: &'a dyn Fn(&Project) -> Vec<String>,
    /// Whether they are ticked too.
    pub others: &'a (dyn Fn() -> bool + Sync),
    /// Looks on another Mac, until the last says to stop: none then.
    pub there: There<'a>,
    /// Whether Yoke still has a project.
    pub has: &'a dyn Fn(&str) -> bool,
    pub now: u64,
}

type AgentsOn<'a> = &'a dyn Fn(&Project, Option<&str>) -> Result<Agents, NoAgents>;

type There<'a> =
    &'a dyn Fn(&str, &[Ask], &(dyn Fn() -> bool + Sync)) -> Result<Option<Found>, String>;

/// A Mac: none for this one.
type Mac = Option<String>;

/// What one look leaves for the next.
#[derive(Debug, Default)]
pub struct Before {
    /// When each project's last whole look on each Mac began.
    whole: HashMap<(String, Mac), u64>,
    /// What couldn't be read on each Mac last time.
    unread: HashMap<Mac, BTreeSet<u64>>,
}

/// What a look did.
#[derive(Debug, Default, PartialEq)]
pub struct Did {
    pub lines: usize,
    pub conversations: usize,
    /// Whether a project's Kitchen is too old to say each agent's session.
    pub old_kitchen: bool,
    pub problems: Vec<String>,
}

/// A commit to look for, with its pull request's number.
pub type Ask = (u64, Commit);

/// What the conversations of one Mac say of the commits asked for.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Found {
    /// One for each commit, in their order, as if for this Mac.
    pub lines: Vec<Line>,
    /// How many conversations were read.
    pub read: usize,
    /// Those that couldn't be, each as a number that is the same the next time.
    pub unread: BTreeSet<u64>,
}

/// Looks through the conversations in `homes` for `asks`. None when `go` said to stop.
pub fn find(
    homes: &[(Kind, PathBuf)],
    asks: &[Ask],
    agents: &Agents,
    go: &(dyn Fn() -> bool + Sync),
) -> Option<Found> {
    let wants: Vec<Want> = (asks.iter())
        .map(|(_, c)| Want {
            at: c.at.unwrap_or(0),
            subject: c.subject.clone(),
        })
        .collect();
    let since = wants.iter().map(|w| w.at).min().unwrap_or(0);
    let found = search::search(homes, since, &wants, go)?;
    let by_link = by_link(&found.conversations);
    let number = |path: &PathBuf| {
        let mut h = std::hash::DefaultHasher::new();
        path.hash(&mut h);
        h.finish()
    };
    Some(Found {
        lines: (asks.iter().enumerate())
            .map(|(n, (pr, c))| line(c, *pr, n, &found.conversations, &by_link, agents))
            .collect(),
        read: found.read,
        unread: found.unread.iter().map(number).collect(),
    })
}

/// A project's commits to look for.
struct Due<'a> {
    project: &'a Project,
    /// The Mac's own lines.
    kept: Vec<Line>,
    agents: Agents,
    /// Each pull request with its commits, and which of them are due.
    commits: Vec<(PullCommits, Vec<usize>)>,
    all: bool,
}

/// One look for every project's commits that have no line, on this Mac and then on each other one
/// in turn. A project whose pull requests, agents or conversations weren't all read gets none for
/// that Mac, and the next look tries again.
pub fn look(projects: &[Project], w: &World, before: &mut Before) -> Did {
    let mut did = Did::default();
    // Once told to stop it stays stopped: a Resume meanwhile doesn't make half a read whole.
    let ended = AtomicBool::new(false);
    let go = || {
        if !ended.load(Ordering::Relaxed) && !(w.go)() {
            ended.store(true, Ordering::Relaxed);
        }
        !ended.load(Ordering::Relaxed)
    };
    let here: Vec<&Project> = projects.iter().collect();
    look_on(None, &here, w, before, &go, &mut did);
    let mut macs: BTreeMap<String, Vec<&Project>> = BTreeMap::new();
    for project in projects {
        for mac in (w.macs)(project) {
            macs.entry(mac).or_default().push(project);
        }
    }
    let unticked = AtomicBool::new(false);
    let go = || {
        if !unticked.load(Ordering::Relaxed) && !(w.others)() {
            unticked.store(true, Ordering::Relaxed);
        }
        !unticked.load(Ordering::Relaxed) && go()
    };
    for (mac, projects) in &macs {
        if !go() {
            break;
        }
        look_on(Some(mac), projects, w, before, &go, &mut did);
    }
    did
}

/// [`look`], on one Mac.
fn look_on(
    mac: Option<&str>,
    projects: &[&Project],
    w: &World,
    before: &mut Before,
    go: &(dyn Fn() -> bool + Sync),
    did: &mut Did,
) {
    let mut due: Vec<Due> = vec![];
    for project in projects {
        if !go() {
            return;
        }
        match self::due(project, mac, w, before) {
            Ok(d) => due.push(d),
            Err(NoAgents::OldKitchen) => did.old_kitchen = true,
            // One Mac that doesn't answer says so for each project.
            Err(NoAgents::Unread(why)) if did.problems.contains(&why) => {}
            Err(NoAgents::Unread(why)) => did.problems.push(why),
        }
    }
    let asks: Vec<Ask> = due.iter().flat_map(Due::asks).collect();
    if asks.is_empty() {
        for d in &due {
            before.done(d, mac, w.now);
        }
        return;
    }
    let found = match mac {
        None => Ok(find(&w.homes, &asks, &Agents::new(), go)),
        Some(mac) => (w.there)(mac, &asks, go),
    };
    let found = match found {
        Ok(Some(found)) => found,
        Ok(None) => return,
        Err(why) => return did.problems.push(why),
    };
    did.conversations += found.read;
    // One that fails twice running isn't waited for any longer.
    let last = before
        .unread
        .insert(mac.map(String::from), found.unread.clone());
    let new = found.unread.difference(&last.unwrap_or_default()).count();
    if new > 0 {
        let whose = mac.unwrap_or("this Mac");
        did.problems
            .push(format!("{new} of {whose}'s conversations couldn't be read"));
        return;
    }
    let mut lines = found.lines.into_iter();
    for d in &due {
        let mut new: Vec<Line> = vec![];
        for (pr, due) in &d.commits {
            let of_pr: Vec<&Line> = d.kept.iter().filter(|l| l.pr == pr.number).collect();
            for i in due {
                let c = &pr.commits[*i];
                let mut line = lines.next().expect("one for each commit");
                line.mac = mac.map(String::from);
                for s in &mut line.sessions {
                    let known = d.agents.get(&s.session).cloned();
                    s.agent = known.or(s.agent.take());
                }
                // Two new ones of the same second can't both be what replaced one.
                let alone = due.iter().filter(|j| pr.commits[**j].at == c.at).count() == 1;
                if let Some(old) = alone.then(|| replaced(&of_pr, pr, line.at)).flatten() {
                    take(&mut line, old);
                }
                new.push(line);
            }
        }
        let _one = WRITE.lock().unwrap_or_else(PoisonError::into_inner);
        // Asked under the lock `forget` takes, so nothing deleted comes back.
        if !go() {
            return;
        }
        if !(w.has)(&d.project.id) {
            continue;
        }
        match append(w.data, &d.project.id, &new) {
            Ok(()) => {
                did.lines += new.len();
                before.done(d, mac, w.now);
            }
            Err(e) => did.problems.push(format!("the lines weren't saved: {e}")),
        }
    }
}

impl Before {
    fn done(&mut self, d: &Due, mac: Option<&str>, now: u64) {
        if d.all {
            let on = (d.project.id.clone(), mac.map(String::from));
            self.whole.insert(on, now);
        }
    }
}

impl Due<'_> {
    fn asks(&self) -> impl Iterator<Item = Ask> + '_ {
        let ask = |pr: &PullCommits, i: usize| {
            let mut c = pr.commits[i].clone();
            // A commit with a link is looked for by that alone.
            if !c.links.is_empty() {
                c.subject.clear();
            }
            (pr.number, c)
        };
        (self.commits.iter()).flat_map(move |(pr, due)| due.iter().map(move |i| ask(pr, *i)))
    }
}

/// What to look for of one project on one Mac.
fn due<'a>(
    project: &'a Project,
    mac: Option<&str>,
    w: &World,
    before: &Before,
) -> Result<Due<'a>, NoAgents> {
    let unread = |e: String| NoAgents::Unread(e);
    let mut kept = lines(w.data, &project.id)
        .map_err(|e| unread(format!("a project's lines couldn't be read: {e}")))?;
    kept.retain(|l| l.mac.as_deref() == mac);
    // Another Mac is asked first: GitHub isn't, for one that is asleep.
    let mut agents = match mac {
        Some(_) => (w.agents)(project, mac)?,
        None => Agents::new(),
    };
    // With no line, everything is due whatever an earlier look saw.
    let updated = (before
        .whole
        .get(&(project.id.clone(), mac.map(String::from))))
    .filter(|_| !kept.is_empty())
    .map(|at| at.saturating_sub(CLOCKS_APART));
    let (pulls, all) =
        (w.pulls)(&project.id, w.now.saturating_sub(MERGED_WITHIN), updated).map_err(unread)?;
    let mut had: HashSet<String> = kept.iter().map(|l| l.commit.clone()).collect();
    let mut commits = vec![];
    for pr in pulls {
        let due: Vec<usize> = (pr.commits.iter().enumerate())
            .filter(|(_, c)| c.at.is_some() && had.insert(c.sha.clone()))
            .map(|(i, _)| i)
            .collect();
        if !due.is_empty() {
            commits.push((pr, due));
        }
    }
    if mac.is_none() && !commits.is_empty() {
        agents = (w.agents)(project, None)?;
    }
    Ok(Due {
        project,
        kept,
        agents,
        commits,
        all,
    })
}

/// The one session each link's id was recorded in; none for an id two sessions recorded.
fn by_link(all: &[Conversation]) -> HashMap<&str, Option<&Conversation>> {
    let mut out: HashMap<&str, Option<&Conversation>> = HashMap::new();
    for c in all {
        for id in &c.links {
            out.entry(id).and_modify(|c| *c = None).or_insert(Some(c));
        }
    }
    out
}

/// The line of commit `c`, the `n`th looked for.
fn line(
    c: &Commit,
    pr: u64,
    n: usize,
    conversations: &[Conversation],
    by_link: &HashMap<&str, Option<&Conversation>>,
    agents: &Agents,
) -> Line {
    let session = |of: &Conversation, how| Session {
        cli: match of.kind {
            Kind::Claude => Cli::Claude,
            Kind::Codex => Cli::Codex,
        },
        session: of.session.clone(),
        agent: agents.get(&of.session).cloned(),
        how,
    };
    let mut line = Line {
        v: 1,
        commit: c.sha.clone(),
        pr,
        at: c.at.unwrap_or(0),
        mac: None,
        missing: vec![],
        found: vec![],
        from: None,
        sessions: vec![],
    };
    for id in &c.links {
        let Some(Some(of)) = by_link.get(id.as_str()) else {
            line.missing.push(id.clone());
            continue;
        };
        line.found.push(id.clone());
        let s = session(of, How::Link);
        if !line.sessions.iter().any(|had| same(had, &s)) {
            line.sessions.push(s);
        }
    }
    if c.links.is_empty() {
        let mut made = conversations.iter().filter(|of| of.made.contains(&n));
        if let (Some(of), None) = (made.next(), made.next()) {
            line.sessions.push(session(of, How::Time));
        }
    }
    line
}

/// The Mac's line of the commit a rebase replaced with one written at `at`: the only one of that
/// second the pull request no longer has, once those a later line took from are set aside.
fn replaced<'a>(of_pr: &[&'a Line], pr: &PullCommits, at: u64) -> Option<&'a Line> {
    let taken: BTreeSet<&str> = of_pr.iter().filter_map(|l| l.from.as_deref()).collect();
    let mut old = of_pr.iter().filter(|l| {
        l.at == at
            && !taken.contains(l.commit.as_str())
            && !pr.commits.iter().any(|c| c.sha == l.commit)
    });
    match (old.next(), old.next()) {
        (Some(one), None) => Some(one),
        _ => None,
    }
}

/// Adds to a commit's line what the line of the commit it replaced had and this look didn't find.
fn take(line: &mut Line, old: &Line) {
    line.from = Some(old.commit.clone());
    for had in &old.sessions {
        if let Some(s) = line.sessions.iter_mut().find(|s| same(s, had)) {
            s.agent = s.agent.take().or_else(|| had.agent.clone());
        } else if had.how == How::Link || line.sessions.is_empty() {
            line.sessions.push(had.clone());
        }
    }
    let (back, missing) = (line.missing.drain(..)).partition(|id| old.found.contains(id));
    line.missing = missing;
    line.found.extend::<Vec<String>>(back);
}

/// The agents of `project` on this Mac by their session: its swarm's, when that runs here, and
/// this Mac's node's.
pub fn agents(b: &KitchenBridge, node: &Path, project: &Project) -> Result<Agents, NoAgents> {
    let unread = |e: String| NoAgents::Unread(format!("a project's agents couldn't be read: {e}"));
    let mut out = node_agents(node).map_err(|e| unread(e.to_string()))?;
    if project.is_local() {
        out.extend(swarm_on(b, LOCAL, &project.kitchen.name, &unread)?);
    }
    Ok(out)
}

/// The agents of `project` on the other Mac `mac` by their session: those of its own swarm there
/// and of each kept as an agent. That Mac's node's come with what is found there.
pub fn agents_there(
    b: &KitchenBridge,
    projects: &[Project],
    project: &Project,
    mac: &str,
) -> Result<Agents, NoAgents> {
    let unread = |e: String| NoAgents::Unread(format!("{mac}'s agents couldn't be read: {e}"));
    let swarms: BTreeSet<&String> = (projects.iter())
        .filter(|p| p.kitchen.host == mac && (p.is_remote_agent() || p.id == project.id))
        .map(|p| &p.kitchen.name)
        .collect();
    let mut out = Agents::new();
    for name in swarms {
        out.extend(swarm_on(b, mac, name, &unread)?);
    }
    Ok(out)
}

/// The agents of the swarm `name` on `host`, none when it isn't running.
fn swarm_on(
    b: &KitchenBridge,
    host: &str,
    name: &str,
    unread: &dyn Fn(String) -> NoAgents,
) -> Result<Agents, NoAgents> {
    let runs = (b
        .list_kitchens(host)
        .map_err(|e| unread(e.to_string()))?
        .iter())
    .any(|i| i.running && (i.id == name || i.name == name));
    if !runs {
        return Ok(Agents::new());
    }
    let status = b
        .kitchen_call(host, name, &["status", "--full"])
        .map_err(|e| unread(e.to_string()))?;
    swarm_agents(&status)
}

/// The sessions in `kitchen status --full`.
fn swarm_agents(status: &str) -> Result<Agents, NoAgents> {
    let unread = || NoAgents::Unread("kitchen status couldn't be read".into());
    let status: Value = serde_json::from_str(status).map_err(|_| unread())?;
    let mut out = Agents::new();
    for a in status["agents"].as_array().ok_or_else(unread)? {
        let a = &a["agent"];
        let Some(session) = a.get("session") else {
            return Err(NoAgents::OldKitchen);
        };
        if let (Some(session), Some(name)) = (session.as_str(), a["name"].as_str()) {
            out.insert(session.into(), name.into());
        }
    }
    Ok(out)
}

/// The sessions of the agents this Mac's node runs or ran.
fn node_agents(node: &Path) -> io::Result<Agents> {
    let kept: BTreeMap<String, crate::yoked::agents::Agent> =
        crate::store::read_json(&node.join("agents/agents.json"))?.unwrap_or_default();
    Ok((kept.into_values())
        .filter_map(|a| Some((a.session?, a.name)))
        .collect())
}

/// Whether the last look met a Kitchen too old to say each agent's session.
static OLD_KITCHEN: AtomicBool = AtomicBool::new(false);

pub fn old_kitchen() -> bool {
    OLD_KITCHEN.load(Ordering::Relaxed)
}

/// Each folder a CLI keeps its conversations in.
pub type Homes = Vec<(Kind, PathBuf)>;

/// Looks once an hour while the switch is on and nothing is stopped, the first time as soon as it
/// is on, and again as soon as the other Macs are ticked.
pub fn start(
    bridge: std::sync::Arc<KitchenBridge>,
    stop: std::sync::Arc<crate::stop::Stop>,
    homes: fn(&crate::store::Store) -> io::Result<Homes>,
) {
    crate::stop::spawn("commit-sessions", move || {
        let mut before = Before::default();
        let mut last: Option<u64> = None;
        let mut off = forgotten();
        let mut others = None;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            if off != forgotten() {
                (before, last, off) = (Before::default(), None, forgotten());
            }
            if !bridge.config().commit_sessions {
                OLD_KITCHEN.store(false, Ordering::Relaxed);
                continue;
            }
            let ticked = bridge.config().commit_sessions_others;
            if newly_ticked(&mut others, ticked.then(others_forgotten)) {
                last = None;
            }
            let now = now();
            // A clock set back doesn't put the next look off.
            let waits = last.is_some_and(|at| at <= now && now - at < EVERY);
            if stop.is_stopped() || waits {
                continue;
            }
            last = Some(now);
            let go = going(&stop, || {
                bridge.config().commit_sessions && off == forgotten()
            });
            let unticked = others_forgotten();
            let others =
                || bridge.config().commit_sessions_others && unticked == others_forgotten();
            let homes = homes(bridge.store());
            let did = look_now(&bridge, homes, &go, &others, now, &mut before);
            OLD_KITCHEN.store(did.old_kitchen, Ordering::Relaxed);
            for why in &did.problems {
                eprintln!("yoke: matching commits to agent sessions: {why}");
            }
        }
    });
}

/// Whether the other Macs were ticked since this was last asked, also when they were unticked and
/// ticked again since. Each is how often they had been unticked by then, and none while they
/// aren't ticked.
fn newly_ticked(before: &mut Option<u64>, now: Option<u64>) -> bool {
    std::mem::replace(before, now) != now && now.is_some()
}

/// Whether a look that begins now goes on: not once anything was stopped, even if it was resumed
/// before this was asked, nor once it isn't `on`.
fn going(
    stop: &std::sync::Arc<crate::stop::Stop>,
    on: impl Fn() -> bool + Sync,
) -> impl Fn() -> bool + Sync {
    let unstopped = stop.unstopped_since();
    move || unstopped() && on()
}

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The commits of a project's pull requests, with times in Unix seconds.
fn pulls(
    b: &KitchenBridge,
    go: &(dyn Fn() -> bool + Sync),
    id: &str,
    merged: u64,
    updated: Option<u64>,
) -> Result<(Vec<PullCommits>, bool), String> {
    let updated = updated.map(|at| at * 1000);
    crate::pull_requests::ship_board::commits(b, id, merged * 1000, updated, go)
        .map_err(|e| e.to_string())
}

fn look_now(
    b: &KitchenBridge,
    homes: io::Result<Homes>,
    go: &(dyn Fn() -> bool + Sync),
    others: &(dyn Fn() -> bool + Sync),
    now: u64,
    before: &mut Before,
) -> Did {
    let failed = |why| Did {
        problems: vec![why],
        ..Did::default()
    };
    let projects = match b.store().load_projects() {
        Ok(all) => all.unwrap_or_default(),
        Err(e) => return failed(format!("the projects couldn't be read: {e}")),
    };
    // Without the accounts, their conversations would be passed over as if they held nothing.
    let homes = match homes {
        Ok(homes) => homes,
        Err(e) => return failed(format!("the accounts couldn't be read: {e}")),
    };
    let node = crate::yoked::contract::dir(&crate::store::home());
    // One answer for a look: a Mac that is asleep takes a while to say so.
    let there: RefCell<HashMap<(String, String), Result<Agents, NoAgents>>> = RefCell::default();
    let w = World {
        data: b.store().dir(),
        homes,
        pulls: &|id, merged, updated| pulls(b, go, id, merged, updated),
        agents: &|p, mac| match mac {
            None => agents(b, &node, p),
            Some(mac) => {
                let own = if p.kitchen.host == mac {
                    p.id.as_str()
                } else {
                    ""
                };
                let of = (mac.to_string(), own.to_string());
                let had = there.borrow().get(&of).cloned();
                had.unwrap_or_else(|| {
                    let read = agents_there(b, &projects, p, mac);
                    there.borrow_mut().insert(of, read.clone());
                    read
                })
            }
        },
        go,
        macs: &|p| other_macs(&projects, p),
        others,
        there: &|mac, asks, go| {
            let yoked = crate::node_local::bundled()?;
            elsewhere::look(b, &yoked, mac, asks, go)
        },
        has: &|id| b.store().get_project(id).is_ok(),
        now,
    };
    look(&projects, &w, before)
}

/// What a trial search found, for the dev command. Only counts.
#[derive(Debug, Default, PartialEq)]
pub struct Counts {
    pub commits: usize,
    pub conversations: usize,
    pub unread: usize,
    /// Commits with a link, and those of them with one that led to a session here.
    pub linked: usize,
    pub linked_here: usize,
    /// Commits without a link, and those of them found by time and subject.
    pub unlinked: usize,
    pub by_time: usize,
    /// Commits whose one session is known, from its link or from `answers`, and what time and
    /// subject alone say of them; the rest of them have no match.
    pub known: usize,
    pub right: usize,
    pub wrong: usize,
}

/// Looks for `commits` and writes nothing. `answers` are sessions already known, by commit.
pub fn count(
    homes: &[(Kind, PathBuf)],
    commits: &[Commit],
    answers: &HashMap<String, String>,
) -> Counts {
    let commits: Vec<&Commit> = commits.iter().filter(|c| c.at.is_some()).collect();
    let wants: Vec<Want> = (commits.iter())
        .map(|c| Want {
            at: c.at.unwrap_or(0),
            subject: c.subject.clone(),
        })
        .collect();
    let since = wants.iter().map(|w| w.at).min().unwrap_or(0);
    let found = search::search(homes, since, &wants, &|| true).unwrap_or_default();
    let by_link = by_link(&found.conversations);
    let mut out = Counts {
        commits: commits.len(),
        conversations: found.read,
        unread: found.unread.len(),
        ..Counts::default()
    };
    for (n, c) in commits.into_iter().enumerate() {
        let look = |c: &Commit| line(c, 0, n, &found.conversations, &by_link, &Agents::new());
        let by_time = look(&Commit {
            links: vec![],
            ..c.clone()
        })
        .sessions;
        let mut known = answers.get(&c.sha).cloned();
        if c.links.is_empty() {
            out.unlinked += 1;
            out.by_time += by_time.len();
        } else {
            let line = look(c);
            out.linked += 1;
            out.linked_here += usize::from(!line.found.is_empty());
            if line.missing.is_empty() && line.sessions.len() == 1 {
                known = known.or(Some(line.sessions[0].session.clone()));
            }
        }
        if let Some(known) = known {
            out.known += 1;
            match by_time.first() {
                Some(s) if s.session == known => out.right += 1,
                Some(_) => out.wrong += 1,
                None => {}
            }
        }
    }
    out
}

/// How much is known of a project's kept commits: all, not checked, and not known. `others` are
/// its other Macs with agents.
pub fn kept(data: &Path, project: &str, others: &[String]) -> io::Result<[usize; 3]> {
    let lines = lines(data, project)?;
    let mut of: BTreeMap<&str, Vec<&Line>> = BTreeMap::new();
    for l in &lines {
        of.entry(&l.commit).or_default().push(l);
    }
    let mut out = [0; 3];
    for (commit, of) in &of {
        out[match shown(of, &expected(&lines, others, commit)).1 {
            Known::Yes => 0,
            Known::NotChecked => 1,
            Known::No => 2,
        }] += 1;
    }
    Ok(out)
}

/// The commits of a project's open and lately merged pull requests, read now.
pub fn commits_now(b: &KitchenBridge, project: &str) -> Result<Vec<Commit>, String> {
    let merged = now().saturating_sub(MERGED_WITHIN);
    let (pulls, _) = pulls(b, &|| true, project, merged, None)?;
    let mut had = HashSet::new();
    Ok((pulls.into_iter().flat_map(|p| p.commits))
        .filter(|c| had.insert(c.sha.clone()))
        .collect())
}

#[cfg(test)]
mod tests;
