//! Which agent session made each commit of a project's pull requests, on this Mac
//! (docs/superpowers/specs/2026-12-25-commit-sessions-design.md). Once an hour, while the host has
//! it on in Settings (`Config::commit_sessions`), Yoke reads the pull requests from GitHub, looks
//! through this Mac's Claude Code and Codex conversations for their commits, and keeps one line per
//! commit in `commits/<project>.jsonl`: ids, times and agents' names, never what was said. Turning
//! the switch off deletes them. An agent can write to its own conversation, so this is for people to
//! read: nothing may use it to allow or refuse anything.

use crate::bridge::KitchenBridge;
use crate::pull_requests::ship_board::{Commit, PullCommits};
use crate::store::{Project, LOCAL};
use search::{Conversation, Want};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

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

/// What a commit is shown as, from its `lines`. `others` are the project's other Macs with agents.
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

/// Deletes what was kept of one project.
pub fn forget_project(data: &Path, project: &str) -> io::Result<()> {
    let _one = WRITE.lock().unwrap_or_else(PoisonError::into_inner);
    gone(std::fs::remove_file(file(data, project)))
}

/// Why a project's agents couldn't be listed.
#[derive(Debug, PartialEq)]
pub enum NoAgents {
    /// Its swarm runs a Kitchen that doesn't say each agent's session.
    OldKitchen,
    Unread(String),
}

/// The agents of a project on this Mac by their session.
pub type Agents = HashMap<String, String>;

/// What a look asks of the app.
pub struct World<'a> {
    pub data: &'a Path,
    pub homes: Homes,
    /// The pull requests' commits: of those merged since the first time and, when the second is
    /// given, updated since then, in Unix seconds; and whether all of them were read.
    #[allow(clippy::type_complexity)]
    pub pulls: &'a dyn Fn(&str, u64, Option<u64>) -> Result<(Vec<PullCommits>, bool), String>,
    pub agents: &'a dyn Fn(&Project) -> Result<Agents, NoAgents>,
    /// Whether the switch is on and nothing is stopped.
    pub go: &'a (dyn Fn() -> bool + Sync),
    /// Whether Yoke still has a project.
    pub has: &'a dyn Fn(&str) -> bool,
    pub now: u64,
}

/// What one look leaves for the next.
#[derive(Debug, Default)]
pub struct Before {
    /// When each project's last whole look began.
    whole: HashMap<String, u64>,
    /// What couldn't be read last time.
    unread: HashSet<PathBuf>,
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

/// A project's commits to look for.
struct Due<'a> {
    project: &'a Project,
    kept: Vec<Line>,
    agents: Agents,
    /// Each pull request with its commits, and which of them are due.
    commits: Vec<(PullCommits, Vec<usize>)>,
    all: bool,
}

/// One look for every project's commits that have no line. A project whose pull requests, agents
/// or conversations weren't all read gets none, and the next look tries again.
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
    let mut due: Vec<Due> = vec![];
    for project in projects {
        if !go() {
            return did;
        }
        match self::due(project, w, before) {
            Ok(d) => due.push(d),
            Err(NoAgents::OldKitchen) => did.old_kitchen = true,
            Err(NoAgents::Unread(why)) => did.problems.push(why),
        }
    }
    let mut wants: Vec<Want> = vec![];
    for c in due.iter().flat_map(Due::due) {
        wants.push(Want {
            at: c.at.unwrap_or(0),
            // A commit with a link is looked for by that alone.
            subject: if c.links.is_empty() {
                c.subject.clone()
            } else {
                String::new()
            },
        });
    }
    if wants.is_empty() {
        for d in &due {
            before.done(d, w.now);
        }
        return did;
    }
    let since = wants.iter().map(|w| w.at).min().unwrap_or(0);
    let Some(found) = search::search(&w.homes, since, &wants, &go) else {
        return did;
    };
    did.conversations = found.read;
    // One that fails twice running isn't waited for any longer.
    let unread: HashSet<PathBuf> = found.unread.into_iter().collect();
    let new = unread.difference(&before.unread).count();
    before.unread = unread;
    if new > 0 {
        did.problems.push(format!(
            "{new} of this Mac's conversations couldn't be read"
        ));
        return did;
    }
    let by_link = by_link(&found.conversations);
    let mut first = 0;
    for d in &due {
        let mut new: Vec<Line> = vec![];
        for (pr, due) in &d.commits {
            let of_pr: Vec<&Line> = d.kept.iter().filter(|l| l.pr == pr.number).collect();
            for i in due {
                let c = &pr.commits[*i];
                let mut line = line(
                    c,
                    pr.number,
                    first,
                    &found.conversations,
                    &by_link,
                    &d.agents,
                );
                first += 1;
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
            return did;
        }
        if !(w.has)(&d.project.id) {
            continue;
        }
        match append(w.data, &d.project.id, &new) {
            Ok(()) => {
                did.lines += new.len();
                before.done(d, w.now);
            }
            Err(e) => did.problems.push(format!("the lines weren't saved: {e}")),
        }
    }
    did
}

impl Before {
    fn done(&mut self, d: &Due, now: u64) {
        if d.all {
            self.whole.insert(d.project.id.clone(), now);
        }
    }
}

impl Due<'_> {
    fn due(&self) -> impl Iterator<Item = &Commit> {
        (self.commits.iter()).flat_map(|(pr, due)| due.iter().map(|i| &pr.commits[*i]))
    }
}

/// What to look for of one project.
fn due<'a>(project: &'a Project, w: &World, before: &Before) -> Result<Due<'a>, NoAgents> {
    let unread = |e: String| NoAgents::Unread(e);
    let kept = lines(w.data, &project.id)
        .map_err(|e| unread(format!("a project's lines couldn't be read: {e}")))?;
    // With no line, everything is due whatever an earlier look saw.
    let updated = (before.whole.get(&project.id))
        .filter(|_| !kept.is_empty())
        .map(|at| at.saturating_sub(CLOCKS_APART));
    let (pulls, all) =
        (w.pulls)(&project.id, w.now.saturating_sub(MERGED_WITHIN), updated).map_err(unread)?;
    let mut had: HashSet<String> = (kept.iter())
        .filter(|l| l.mac.is_none())
        .map(|l| l.commit.clone())
        .collect();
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
    let agents = if commits.is_empty() {
        Agents::new()
    } else {
        (w.agents)(project)?
    };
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

/// This Mac's line of the commit a rebase replaced with one written at `at`: the only one of that
/// second the pull request no longer has, once those a later line took from are set aside.
fn replaced<'a>(of_pr: &[&'a Line], pr: &PullCommits, at: u64) -> Option<&'a Line> {
    let taken: BTreeSet<&str> = of_pr.iter().filter_map(|l| l.from.as_deref()).collect();
    let mut old = of_pr.iter().filter(|l| {
        l.at == at
            && l.mac.is_none()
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
    let k = &project.kitchen;
    if k.host != LOCAL {
        return Ok(out);
    }
    let runs = (b
        .list_kitchens(LOCAL)
        .map_err(|e| unread(e.to_string()))?
        .iter())
    .any(|i| i.running && (i.id == k.name || i.name == k.name));
    if runs {
        let status = b
            .kitchen_call(LOCAL, &k.name, &["status", "--full"])
            .map_err(|e| unread(e.to_string()))?;
        out.extend(swarm_agents(&status)?);
    }
    Ok(out)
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
type Homes = Vec<(Kind, PathBuf)>;

/// Looks once an hour while the switch is on and nothing is stopped, the first time as soon as it
/// is on.
pub fn start(
    bridge: std::sync::Arc<KitchenBridge>,
    stop: std::sync::Arc<crate::stop::Stop>,
    homes: fn(&crate::store::Store) -> io::Result<Homes>,
) {
    crate::stop::spawn("commit-sessions", move || {
        let mut before = Before::default();
        let mut last: Option<u64> = None;
        let mut off = forgotten();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            if off != forgotten() {
                (before, last, off) = (Before::default(), None, forgotten());
            }
            if !bridge.config().commit_sessions {
                OLD_KITCHEN.store(false, Ordering::Relaxed);
                continue;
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
            let did = look_now(&bridge, homes(bridge.store()), &go, now, &mut before);
            OLD_KITCHEN.store(did.old_kitchen, Ordering::Relaxed);
            for why in &did.problems {
                eprintln!("yoke: matching commits to agent sessions: {why}");
            }
        }
    });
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
    let w = World {
        data: b.store().dir(),
        homes,
        pulls: &|id, merged, updated| pulls(b, go, id, merged, updated),
        agents: &|p| agents(b, &node, p),
        go,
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

/// How much is known of a project's kept commits: all, not checked, and not known.
pub fn kept(data: &Path, project: &str) -> io::Result<[usize; 3]> {
    let lines = lines(data, project)?;
    let mut of: BTreeMap<&str, Vec<&Line>> = BTreeMap::new();
    for l in &lines {
        of.entry(&l.commit).or_default().push(l);
    }
    let mut out = [0; 3];
    for lines in of.values() {
        out[match shown(lines, &[]).1 {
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
