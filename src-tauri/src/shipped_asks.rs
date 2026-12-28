//! A person who asked for something in the project's chat hears there when it is out: one post from
//! Yoke in the thread of the message they asked in, naming them, what shipped, and the release it
//! is in with a link, or what changed when the project makes no releases.
//!
//! The host's Mac looks at the closed tasks whose descriptions cite a person's message
//! (`msg-ID`) and whose close reasons name pull requests, and posts once GitHub shows all of them
//! in what the repository last shipped (`pull_requests::out`). What it has told is in
//! `shipped-asks.json`, and in the names of its posts, so a crash between the two tells no one
//! twice. Only tasks closed after a project's first look count, so nobody gets a list of old work.
//! Nothing is looked at or posted while everything is stopped.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::accountable::PersonKey;
use crate::beads::Bead;
use crate::bridge::{KitchenBridge, Result};
use crate::chat::{Author, Event, Role, Threads};
use crate::front_facts::epoch_ms;
use crate::pull_requests::out::{How, Landed, Latest, Live, Source};
use crate::store::{read_json, write_json, Project};

pub const EVERY: Duration = Duration::from_secs(5 * 60);
const FILE: &str = "shipped-asks.json";

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// A task done this long ago that still isn't out is no longer looked at.
const WAIT_MS: u64 = 180 * DAY_MS;
/// Until the repository ships again, a task is asked about again only when the last answer was
/// missing or nothing marks its shipping, and then this much later.
const AGAIN_MS: u64 = 15 * 60 * 1000;
/// The most tasks one post names, and the most pull requests it links for one.
const NAMED: usize = 10;
const LINKED: usize = 3;
const TITLE_MAX: usize = 160;

/// Project id → what was seen of it.
type Ledger = BTreeMap<String, Seen>;

#[derive(Debug, Default, Clone, PartialEq, Deserialize, Serialize)]
struct Seen {
    /// When this Mac first looked, in ms.
    since: u64,
    /// The tasks that need no more looks (told, or no person asked), and when each was closed.
    #[serde(default)]
    settled: BTreeMap<String, u64>,
    /// The tasks that weren't out yet.
    #[serde(default)]
    waiting: BTreeMap<String, Looked>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
struct Looked {
    at: u64,
    /// What the task's repositories had shipped then.
    shipped: String,
    /// The answer holds until they ship again.
    firm: bool,
}

/// A pull request as a close reason names it.
type Ref = (Option<String>, u64);

/// The pull requests a close reason names, as `shippedIn` in src/shipStageLogic.ts reads them:
/// closers write the pull request there, so a bare `#12` is one, unless it follows "issue" or
/// another word that says it isn't.
fn pull_refs(reason: &str) -> Vec<Ref> {
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"https?://[^\s<>]+|(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)?)?#[1-9][0-9]*\b")
            .expect("valid")
    });
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)^https://github\.com/([a-z0-9_.-]+/[a-z0-9_.-]+)/pull/([1-9][0-9]*)(?:[/?#].*)?$",
        )
        .expect("valid")
    });
    static OTHER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(?:issues?|bead|task|epic)\s+$").expect("valid"));
    let mut found: Vec<Ref> = Vec::new();
    for m in TOKEN.find_iter(reason) {
        let token = m
            .as_str()
            .trim_end_matches(['.', ',', ';', ':', '!', '?', ')']);
        let named = if token.starts_with("http") {
            let Some(c) = URL.captures(token) else {
                continue;
            };
            (Some(c[1].to_string()), c[2].parse())
        } else {
            let (name, number) = token.rsplit_once('#').expect("the pattern has one");
            let before = &reason[..m.start()];
            let word = name.to_ascii_lowercase();
            if matches!(
                word.as_str(),
                "c" | "issue" | "issues" | "bead" | "task" | "epic"
            ) || name.is_empty() && (OTHER.is_match(before) || before.ends_with('/'))
            {
                continue;
            }
            let repo = (!name.is_empty() && word != "pr").then(|| name.to_string());
            (repo, number.parse())
        };
        if let (repo, Ok(number)) = named {
            if !found.contains(&(repo.clone(), number)) {
                found.push((repo, number));
            }
        }
    }
    found
}

/// The ids of the messages a task's description cites, in order.
fn cited(bead: &Bead) -> Vec<&str> {
    static CITED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\bmsg-([0-9A-Za-z]+)").expect("valid"));
    let ids = CITED.captures_iter(&bead.description);
    ids.filter_map(|c| c.get(1)).map(|m| m.as_str()).collect()
}

/// The tasks under epic `id`, however deep.
fn under<'a>(id: &str, children: &HashMap<&str, Vec<&'a Bead>>) -> Vec<&'a Bead> {
    let mut seen = HashSet::from([id.to_string()]);
    let mut found: Vec<&Bead> = Vec::new();
    let mut next = vec![id.to_string()];
    while let Some(id) = next.pop() {
        for child in children.get(id.as_str()).into_iter().flatten() {
            if seen.insert(child.id.clone()) {
                found.push(child);
                next.push(child.id.clone());
            }
        }
    }
    found
}

/// A closed task that a message asked for and pull requests did.
struct Done<'a> {
    bead: &'a Bead,
    closed: u64,
    cites: Vec<&'a str>,
    refs: Vec<Ref>,
}

/// When `bead` was closed, if that is recent enough to tell anyone of. One closed before the
/// project's first look is old work.
fn closed_lately(bead: &Bead, seen: &Seen, now: u64) -> Option<u64> {
    let closed = bead.closed_at.as_deref().and_then(epoch_ms)?;
    // `closed_at` is to the second.
    let lately = closed + 1000 > seen.since && now.saturating_sub(closed) <= WAIT_MS;
    (bead.status == "closed" && lately).then_some(closed)
}

/// The tasks to look at now. An epic's pull requests are its tasks'; a message that one of its
/// tasks cites too is that task's to answer when it can, told already or not, so no one hears of
/// the same work twice.
fn done<'a>(beads: &'a [Bead], seen: &Seen, now: u64) -> Vec<Done<'a>> {
    let mut children: HashMap<&str, Vec<&Bead>> = HashMap::new();
    for b in beads {
        if let Some(up) = b.parent.as_deref() {
            children.entry(up).or_default().push(b);
        }
    }
    // All the pull requests a task is told of with.
    let refs_of = |b: &Bead| {
        let mut refs = pull_refs(b.close_reason.as_deref().unwrap_or_default());
        if b.issue_type == "epic" {
            for task in under(&b.id, &children) {
                refs.extend(pull_refs(task.close_reason.as_deref().unwrap_or_default()));
            }
        }
        let mut seen = HashSet::new();
        refs.retain(|r| seen.insert(r.clone()));
        refs
    };
    let mut found: Vec<Done> = (beads.iter())
        .filter(|b| !seen.settled.contains_key(&b.id))
        .filter_map(|bead| {
            let closed = closed_lately(bead, seen, now)?;
            let mut cites = cited(bead);
            if cites.is_empty() {
                return None;
            }
            if bead.issue_type == "epic" {
                for task in under(&bead.id, &children) {
                    let theirs = cited(task);
                    if cites.iter().any(|id| theirs.contains(id))
                        && closed_lately(task, seen, now).is_some()
                        && !refs_of(task).is_empty()
                    {
                        cites.retain(|id| !theirs.contains(id));
                    }
                }
            }
            let refs = refs_of(bead);
            (!cites.is_empty() && !refs.is_empty()).then_some(Done {
                bead,
                closed,
                cites,
                refs,
            })
        })
        .collect();
    found.sort_by(|a, b| (a.closed, &a.bead.id).cmp(&(b.closed, &b.bead.id)));
    found
}

/// Who asked for a task: each person once, with the first message of theirs it cites that is
/// still in the chat. Agents' messages, and what Yoke sent for the host, are no one's ask.
fn askers<'a>(cites: &[&'a str], events: &'a [Event]) -> Vec<(&'a str, &'a Author)> {
    let mut found: Vec<(&str, &Author)> = Vec::new();
    for &id in cites {
        let gone =
            |e: &Event| matches!(e, Event::Cancelled { id: i, deleted: true, .. } if i == id);
        let by = events.iter().find_map(|e| match e {
            Event::Sent {
                id: i,
                author,
                unwatched,
                ..
            } if i == id && (!unwatched || crate::chat::to_people(e)) => Some(author),
            Event::Steered { id: i, author, .. } if i == id => Some(author),
            _ => None,
        });
        let Some(by) = by.filter(|a| matches!(a.role, Role::Host | Role::Guest)) else {
            continue;
        };
        let person = PersonKey::of_author(by);
        if !events.iter().any(gone) && !found.iter().any(|(_, a)| PersonKey::of_author(a) == person)
        {
            found.push((id, by));
        }
    }
    found
}

/// Where a task is out, over all its pull requests.
#[derive(Debug, Clone, PartialEq)]
enum Where {
    /// Each release's tag and page.
    Releases(Vec<(String, String)>),
    Live,
    Merged,
}

/// A task that is out.
#[derive(Debug)]
struct Out {
    title: String,
    place: Where,
    /// The pull requests that did it.
    pulls: Vec<(String, u64)>,
}

enum Look {
    Out(Out),
    /// Not yet, or GitHub didn't say; none when it couldn't say what the repositories shipped.
    Not(Option<Looked>),
}

/// GitHub, asked once in a look for what each repository shipped.
struct Asked<'a> {
    source: &'a dyn Source,
    repos: HashMap<Ref, Option<String>>,
    latest: HashMap<String, Option<Latest>>,
}

impl Asked<'_> {
    fn look(&mut self, task: &Done, before: Option<&Looked>, now: u64) -> Look {
        let mut pulls = Vec::new();
        for (name, number) in &task.refs {
            let source = self.source;
            // Every number in one repository is found the same way.
            let repo = (self.repos.entry((name.clone(), 0)))
                .or_insert_with(|| source.repo(name.as_deref(), *number));
            let Some(repo) = repo.clone() else {
                return Look::Not(None);
            };
            let latest = (self.latest.entry(repo.clone())).or_insert_with(|| source.latest(&repo));
            let Some(latest) = latest.clone() else {
                return Look::Not(None);
            };
            pulls.push((repo, *number, latest));
        }
        let shipped: BTreeSet<String> = (pulls.iter())
            .map(|(repo, _, l)| format!("{repo}@{}", l.at.as_deref().unwrap_or_default()))
            .collect();
        let shipped = shipped.into_iter().collect::<Vec<_>>().join(" ");
        if let Some(last) = before.filter(|l| l.shipped == shipped) {
            if last.firm || now.saturating_sub(last.at) < AGAIN_MS {
                return Look::Not(Some(last.clone()));
            }
        }
        let not = |firm| {
            Look::Not(Some(Looked {
                at: now,
                shipped: shipped.clone(),
                firm,
            }))
        };
        let mut out: Vec<(String, u64, How)> = Vec::new();
        for (repo, number, latest) in &pulls {
            match self.source.landed(repo, *number, latest) {
                Some(Landed::Yes) => out.push((repo.clone(), *number, latest.how.clone())),
                Some(Landed::Dropped) => {}
                // Only a new release or deployment can change it, where there are any.
                Some(Landed::NotYet) => return not(latest.at.is_some()),
                None => return not(false),
            }
        }
        if out.is_empty() {
            return not(true);
        }
        let mut releases = Vec::new();
        for (_, _, how) in &out {
            if let How::Release { tag, url } = how {
                if !releases.contains(&(tag.clone(), url.clone())) {
                    releases.push((tag.clone(), url.clone()));
                }
            }
        }
        let every = |f: fn(&How) -> bool| out.iter().all(|(_, _, how)| f(how));
        let place = if every(|h| matches!(h, How::Release { .. })) {
            Where::Releases(releases)
        } else if every(|h| *h != How::Merged) {
            Where::Live
        } else {
            Where::Merged
        };
        Look::Out(Out {
            title: line(&task.bead.title),
            place,
            pulls: out.into_iter().map(|(repo, n, _)| (repo, n)).collect(),
        })
    }
}

/// Words from a task or a pull request as part of a line: nothing in them can mention anyone,
/// close a link or start markup, and secret-looking strings are out.
fn line(text: &str) -> String {
    let text = crate::chat::plain(&crate::secrets::redact(text));
    let text: String = (text.chars())
        .filter(|c| !matches!(c, '`' | '*' | '<' | '>' | '\\' | '\0'))
        .map(|c| match c {
            '@' => '＠',
            '“' | '”' => '\'',
            c => c,
        })
        .collect();
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() > TITLE_MAX {
        text.chars().take(TITLE_MAX - 1).chain(['…']).collect()
    } else {
        text
    }
}

/// The handle that mentions `name` in the chat: the whole name joined with hyphens, which is
/// theirs even when someone shares their first name. Empty for someone without a name.
fn handle(name: &str) -> String {
    let Some(key) = crate::mention::handles(name).into_iter().next() else {
        return String::new();
    };
    let written = name.split_whitespace().collect::<Vec<_>>().join("-");
    if crate::mention::mention_key(&written) == key {
        written
    } else {
        key
    }
}

fn list(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [most @ .., last] => format!("{} and {last}", most.join(", ")),
    }
}

/// The post: who asked, where it is, what it was, and where to read more. A release's page says
/// what is new in it; without one, each task's pull requests do, by the titles `title` gives.
fn words(name: &str, tasks: &[&Out], title: &dyn Fn(&str, u64) -> Option<String>) -> String {
    let changes = |t: &Out| -> String {
        let links: Vec<String> = (t.pulls.iter().take(LINKED))
            .map(|(repo, n)| {
                let words = title(repo, *n).map(|t| line(&t)).unwrap_or_default();
                // Quoted, so a question in it isn't taken for Yoke's.
                let words = if words.is_empty() {
                    "the pull request".into()
                } else {
                    format!("“{words}”")
                };
                format!("[{words}](https://github.com/{repo}/pull/{n})")
            })
            .collect();
        format!("What changed: {}.", list(&links))
    };
    let (state, more) = match &tasks[0].place {
        Where::Releases(all) => {
            let tags: Vec<String> = all.iter().map(|(tag, _)| line(tag)).collect();
            let links: Vec<String> = (all.iter())
                .map(|(tag, url)| format!("[What's new in {}]({url})", line(tag)))
                .collect();
            (format!("out in {}", list(&tags)), Some(links.join(", ")))
        }
        Where::Live => ("live".into(), None),
        Where::Merged => ("done and merged".into(), None),
    };
    let to = handle(name);
    let start = if to.is_empty() {
        "What you asked for".to_string()
    } else {
        format!("@{to}, what you asked for")
    };
    if let [one] = tasks {
        let more = more.unwrap_or_else(|| changes(one));
        return format!("{start} is {state}: “{}”.\n\n{more}", one.title);
    }
    let mut text = format!("{start} is {state}:\n");
    for t in tasks.iter().take(NAMED) {
        let what = if more.is_none() {
            format!(" {}", changes(t))
        } else {
            String::new()
        };
        text.push_str(&format!("\n- “{}”.{what}", t.title));
    }
    if tasks.len() > NAMED {
        text.push_str(&format!("\n- And {} more.", tasks.len() - NAMED));
    }
    if let Some(more) = more {
        text.push_str(&format!("\n\n{more}"));
    }
    text
}

struct Mac<'a> {
    dir: &'a Path,
    threads: &'a Threads,
    /// The host's name as the project's people see it.
    host: &'a str,
    running: &'a dyn Fn() -> bool,
}

impl Mac<'_> {
    /// One look at `project`, whose tasks are `beads`. A failed post is tried again at the next.
    fn look(
        &self,
        project: &str,
        beads: &[Bead],
        source: &dyn Source,
        seen: &mut Seen,
        now: u64,
    ) -> Result<()> {
        seen.settled
            .retain(|_, at| now.saturating_sub(*at) <= WAIT_MS);
        let tasks = done(beads, seen, now);
        let open: HashSet<&str> = tasks.iter().map(|t| t.bead.id.as_str()).collect();
        seen.waiting.retain(|id, _| open.contains(id.as_str()));
        if tasks.is_empty() {
            return Ok(());
        }
        let events = self.threads.load(project)?;
        let told: HashSet<(&str, &str)> = (events.iter())
            .filter_map(|e| match e {
                Event::Posted { file, .. } => crate::chat::shipped_post(file),
                _ => None,
            })
            .flat_map(|(message, beads)| beads.split('+').map(move |b| (message, b)))
            .collect();
        let mut asked = Asked {
            source,
            repos: HashMap::new(),
            latest: HashMap::new(),
        };
        let mut outs: HashMap<&str, Out> = HashMap::new();
        // One post for each message and place, however many of its tasks went out together.
        let mut posts: Vec<(&str, &Author, Vec<&Done>)> = Vec::new();
        for task in &tasks {
            if !(self.running)() {
                return Ok(());
            }
            let id = task.bead.id.as_str();
            let mut to = askers(&task.cites, &events);
            to.retain(|(message, _)| !told.contains(&(*message, id)));
            if to.is_empty() {
                seen.waiting.remove(id);
                seen.settled.insert(id.into(), task.closed);
                continue;
            }
            match asked.look(task, seen.waiting.get(id), now) {
                Look::Not(Some(looked)) => {
                    seen.waiting.insert(id.into(), looked);
                }
                Look::Not(None) => {}
                Look::Out(out) => {
                    for (message, by) in to {
                        let same = posts.iter_mut().find(|(m, _, tasks)| {
                            *m == message && outs[tasks[0].bead.id.as_str()].place == out.place
                        });
                        match same {
                            Some((_, _, tasks)) => tasks.push(task),
                            None => posts.push((message, by, vec![task])),
                        }
                    }
                    outs.insert(id, out);
                }
            }
        }
        let members = crate::room::HostRoom::load(self.dir, project)?
            .map(|h| h.room.members)
            .unwrap_or_default();
        let title = |repo: &str, n: u64| source.title(repo, n);
        let mut failed = None;
        let mut unsaid: HashSet<&str> = HashSet::new();
        for (message, by, tasks) in &posts {
            let ids: Vec<&str> = tasks.iter().map(|t| t.bead.id.as_str()).collect();
            // By the name they have now, which is the one that mentions them.
            let member = members.iter().find(|m| !by.id.is_empty() && m.id == by.id);
            let name = match (by.role, member) {
                (Role::Host, _) => self.host,
                (_, Some(m)) => &m.name,
                _ => &by.name,
            };
            let out: Vec<&Out> = ids.iter().map(|id| &outs[id]).collect();
            let text = words(name, &out, &title);
            let posted = if (self.running)() {
                (self.threads).post_shipped(self.dir, project, message, &ids, text)
            } else {
                unsaid.extend(ids);
                continue;
            };
            if let Err(e) = posted {
                unsaid.extend(ids);
                failed.get_or_insert(e);
            }
        }
        for task in &tasks {
            let id = task.bead.id.as_str();
            if outs.contains_key(id) && !unsaid.contains(id) {
                seen.waiting.remove(id);
                seen.settled.insert(id.into(), task.closed);
            }
        }
        failed.map_or(Ok(()), Err)
    }
}

/// One look at every project this Mac hosts.
pub(crate) fn tick(
    bridge: &KitchenBridge,
    threads: &Threads,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
) -> Result<()> {
    let source = |p: &Project, look: &mut dyn FnMut(&dyn Source) -> Result<()>| {
        look(&Live {
            bridge,
            project: &p.id,
        })
    };
    tick_with(
        bridge,
        threads,
        hosts,
        running,
        &source,
        crate::chat::now_ms(),
    )
}

type With<'a> = &'a dyn Fn(&Project, &mut dyn FnMut(&dyn Source) -> Result<()>) -> Result<()>;

fn tick_with(
    bridge: &KitchenBridge,
    threads: &Threads,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
    source: With,
    now: u64,
) -> Result<()> {
    let dir = bridge.store().dir();
    let path = dir.join(FILE);
    let mut ledger: Ledger = read_json(&path)?.unwrap_or_default();
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    let host = bridge.host_author().name;
    for project in projects.iter().filter(|p| hosts(&p.id)) {
        if !running() {
            break;
        }
        let before = ledger.get(&project.id).cloned();
        let mut seen = before.clone().unwrap_or(Seen {
            since: now,
            ..Seen::default()
        });
        let mut look = || -> Result<()> {
            // Its first look only marks when it began.
            if before.is_none() {
                return Ok(());
            }
            let beads = crate::ideas::without(crate::beads::list_in_turn(bridge, project)?);
            let mac = Mac {
                dir,
                threads,
                host: &host,
                running,
            };
            source(project, &mut |s| {
                mac.look(&project.id, &beads, s, &mut seen, now)
            })
        };
        if let Err(e) = look() {
            crate::applog::write(&format!("Shipped asks in {}: {e}", project.name));
        }
        if before.as_ref() != Some(&seen) {
            ledger.insert(project.id.clone(), seen);
            write_json(&path, &ledger)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
