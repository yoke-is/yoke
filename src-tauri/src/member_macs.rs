//! The Macs of each person in a shared project, for everyone's agents panel. Each person's Yoke
//! reads its own (`tick`): this Mac, every Mac it reaches, and those the person listed by hand
//! (`Listed`), which Yoke has no connection to. An invited person's Yoke sends its list to the
//! host's app (`dm::Sealed::Macs`), which sends everyone's to everyone let in with the project's
//! agents. Of a Mac only its name, how many agents it has in each state and what it is for go:
//! never its address, its agents' names or what they work on.

use crate::fleet::{Counts, Reach};
use crate::store::{Project, LOCAL};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io;
use std::path::Path;
use std::time::Duration;

/// How often to look whether the counts are due, so the first read comes soon after a project is
/// shared or joined.
pub const LOOK: Duration = Duration::from_secs(15);
/// How often the counts are read again while a project is shared or joined.
const EVERY_MS: u64 = 5 * 60_000;
/// Counts read longer ago than this say nothing of now, so the Mac is listed without them.
const FRESH_MS: u64 = 20 * 60_000;
/// How often an invited person's Yoke says its list again when nothing in it changed.
pub const SAY_AGAIN_MS: u64 = 15 * 60_000;
/// Counts someone's Yoke last sent longer ago than this aren't shown: it closed, or went offline.
const HEARD_MS: u64 = 40 * 60_000;
/// How long a list from a Yoke that says nothing more stays: a Mac its person got rid of goes.
const KEPT_MS: u64 = 30 * 24 * 60 * 60_000;
/// The most Macs taken from one person's Yoke, and the most of their Yokes heard.
const MACS_MAX: usize = 40;
const YOKES_MAX: usize = 5;
const NAME_MAX: usize = 60;
const COUNT_MAX: usize = 999;

/// What this Mac last read, and the Macs its person listed by hand.
const READ: &str = "macs-read.json";
const LISTED: &str = "macs-listed.json";
const LOG: &str = "macs-listed.jsonl";

/// The one thing a Mac can be said to be for, so far.
const CI: &str = "ci";
/// What a Mac known only by its network address is called.
const NAMELESS: &str = "Another Mac";

/// One Mac as everyone in the project sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Mac {
    pub name: String,
    /// How many of its agents are in each state; none while that isn't known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<Counts>,
    /// What it does for the project when it isn't running agents: `ci`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Listed by hand: Yoke has no connection to it, so it can't say what runs there.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_hand: bool,
    /// The Mac the project's own agents run on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub here: bool,
    /// Of `agents`, those that aren't the project's own, on the Mac those run on: a window counts
    /// the project's live beside them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub others: Option<Counts>,
    /// The agents of each swarm on that Mac, by the swarm's id, for its person's own window, which
    /// lists some of those swarms in rows of their own. Never sent to anyone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub swarms: Option<BTreeMap<String, Counts>>,
}

/// One Mac and whose it is, as the agents snapshot carries it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedMac {
    /// Its person's member id; none for the host's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member: Option<String>,
    /// Its person's name as the room lists them; empty for the host's, whose name goes beside.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner: String,
    #[serde(flatten)]
    pub mac: Mac,
}

/// What one of a person's Yokes last said of their Macs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Told {
    /// Which of their Yokes: a random word it made up for this alone.
    pub yoke: String,
    /// When it came, by the host's clock.
    pub at: u64,
    pub macs: Vec<Mac>,
}

/// A Mac the person listed by hand, or said the role of.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Listed {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Kept {
    #[serde(default)]
    yoke: String,
    #[serde(default)]
    at: u64,
    #[serde(default)]
    macs: Vec<ReadMac>,
}

/// A Mac Yoke reaches. Its address stays in this file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct ReadMac {
    host: String,
    name: String,
    /// Its agents by swarm, those of its node under `NODE`.
    swarms: Option<BTreeMap<String, Counts>>,
}

/// Where the project's own agents run: the Mac's address, and the id of their swarm there.
pub type Here<'a> = (&'a str, &'a str);

/// What a node's agents are counted under, which no swarm's id is.
const NODE: &str = "node";

fn total<'a>(counts: impl Iterator<Item = &'a Counts>) -> Counts {
    counts.fold(Counts::default(), |a, b| Counts {
        working: a.working + b.working,
        idle: a.idle + b.idle,
        blocked: a.blocked + b.blocked,
        other: a.other + b.other,
    })
}

/// `name` as others may be shown it: on one line, short, with nothing secret-looking in it.
fn clean_name(name: &str) -> String {
    let words: Vec<&str> = name
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect();
    let name = crate::secrets::redact(&words.join(" "));
    name.chars()
        .take(NAME_MAX)
        .collect::<String>()
        .trim()
        .into()
}

/// A Mac's name from the address Yoke reaches it at: never the account, the network or an IP.
fn name_of(host: &str) -> String {
    let at = host.rsplit('@').next().unwrap_or(host);
    let label = at.split('.').next().unwrap_or(at);
    let address = at.contains(':') || at.chars().all(|c| c.is_ascii_digit() || c == '.');
    match clean_name(label) {
        _ if address => NAMELESS.into(),
        n if n.is_empty() => NAMELESS.into(),
        n => n,
    }
}

fn clean_role(role: Option<String>) -> Option<String> {
    role.filter(|r| r == CI)
}

/// The Macs someone else's Yoke sent, with only what a Mac's row shows.
fn clean(macs: Vec<Mac>) -> Vec<Mac> {
    let cap = |n: usize| n.min(COUNT_MAX);
    macs.into_iter()
        .take(MACS_MAX)
        .map(|m| Mac {
            name: clean_name(&m.name),
            agents: m.agents.map(|c| Counts {
                working: cap(c.working),
                idle: cap(c.idle),
                blocked: cap(c.blocked),
                other: cap(c.other),
            }),
            role: clean_role(m.role),
            by_hand: m.by_hand,
            // Only the host's own app says where the project's agents run.
            here: false,
            others: None,
            swarms: None,
        })
        .filter(|m| !m.name.is_empty())
        .collect()
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// `read` with what the person listed: the role of a Mac Yoke reaches, else a Mac of its own.
fn with_listed(mut read: Vec<Mac>, listed: Vec<Listed>) -> Vec<Mac> {
    for l in listed {
        match read.iter_mut().find(|m| same(&m.name, &l.name)) {
            Some(m) => m.role = l.role,
            None => read.push(Mac {
                name: l.name,
                agents: None,
                role: l.role,
                by_hand: true,
                here: false,
                others: None,
                swarms: None,
            }),
        }
    }
    read
}

fn kept(dir: &Path) -> Kept {
    std::fs::read(dir.join(READ))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// The Macs the person listed by hand, in the order they were listed.
pub fn listed(dir: &Path) -> io::Result<Vec<Listed>> {
    match std::fs::read(dir.join(LISTED)) {
        Ok(b) => serde_json::from_slice(&b).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// This person's Macs as the others are sent them, and which Yoke says so. `here`: where
/// the project's own agents run, in the host's app. Empty until the first read.
pub fn own(dir: &Path, here: Option<Here>, now: u64) -> (String, Vec<Mac>) {
    let k = kept(dir);
    let macs = shared(dir, &k, here, now);
    (k.yoke, macs)
}

/// The Macs `k` read, and those listed by hand, as others are sent them.
fn shared(dir: &Path, k: &Kept, here: Option<Here>, now: u64) -> Vec<Mac> {
    let fresh = now.abs_diff(k.at) < FRESH_MS;
    let read = (k.macs.iter())
        .map(|m| {
            let swarms = m.swarms.as_ref().filter(|_| fresh);
            let swarm = here.filter(|(host, _)| *host == m.host).map(|(_, id)| id);
            let others = swarm.filter(|id| !id.is_empty()).zip(swarms);
            Mac {
                here: swarm.is_some(),
                name: m.name.clone(),
                others: others
                    .map(|(id, all)| total(all.iter().filter(|(k, _)| *k != id).map(|(_, c)| c))),
                agents: swarms.map(|all| total(all.values())),
                role: None,
                by_hand: false,
                swarms: None,
            }
        })
        .collect();
    let by_hand = listed(dir).unwrap_or_else(|e| {
        eprintln!("yoke: reading the Macs listed by hand: {e}");
        Vec::new()
    });
    with_listed(read, by_hand)
}

/// This person's Macs for their own window, which lists the Macs it reaches by itself: once a read
/// is old, nothing is shared any more, so only what the person listed still holds.
pub fn for_window(dir: &Path, here: Here, now: u64) -> Vec<Mac> {
    // One read for all of it: a new one can replace the file at any moment.
    let k = kept(dir);
    let mut macs = shared(dir, &k, Some(here), now);
    if now.abs_diff(k.at) >= FRESH_MS {
        macs.retain(|m| m.by_hand || m.role.is_some());
    } else if let Some(m) = macs.iter_mut().find(|m| m.here) {
        let read = k.macs.into_iter().find(|r| r.host == here.0);
        m.swarms = read.and_then(|r| r.swarms);
    }
    macs
}

/// Keep what one of a person's Yokes sent, in place of what that one said before.
pub fn hear(told: &mut Vec<Told>, yoke: &str, macs: Vec<Mac>, now: u64) {
    let yoke: String = yoke.chars().take(NAME_MAX).collect();
    told.retain(|t| t.yoke != yoke);
    told.insert(
        0,
        Told {
            yoke,
            at: now,
            macs: clean(macs),
        },
    );
    told.truncate(YOKES_MAX);
}

/// Drop what a Yoke said too long ago to show; whether anything went.
pub fn forget_old(told: &mut Vec<Told>, now: u64) -> bool {
    let before = told.len();
    told.retain(|t| now.saturating_sub(t.at) < KEPT_MS);
    told.len() < before
}

/// When the next of the counts `told` still shows stop holding; none when it shows none.
pub fn holds_until(told: &[Told], now: u64) -> Option<u64> {
    let counted = told
        .iter()
        .filter(|t| t.macs.iter().any(|m| m.agents.is_some()));
    counted
        .map(|t| t.at + HEARD_MS)
        .filter(|at| *at > now)
        .min()
}

/// One person's Macs from all their Yokes, each once: as the Yoke heard last says, but for its
/// counts, which come from whichever Yoke knows them.
pub fn of_member(told: &[Told], now: u64) -> Vec<Mac> {
    let mut out: Vec<Mac> = Vec::new();
    let mut newest: Vec<&Told> = told
        .iter()
        .filter(|t| now.saturating_sub(t.at) < KEPT_MS)
        .collect();
    newest.sort_by_key(|t| std::cmp::Reverse(t.at));
    for t in newest {
        let heard = now.saturating_sub(t.at) < HEARD_MS;
        let mut said: Vec<Mac> = Vec::new();
        for m in &t.macs {
            let m = Mac {
                agents: m.agents.clone().filter(|_| heard),
                ..m.clone()
            };
            // Two of one Yoke's Macs may share a name: they are two Macs.
            match out.iter_mut().find(|o| same(&o.name, &m.name)) {
                Some(o) => {
                    o.agents = o.agents.take().or(m.agents);
                    o.role = o.role.take().or(m.role);
                    o.by_hand &= m.by_hand;
                }
                None => said.push(m),
            }
        }
        out.extend(said);
    }
    out
}

/// Whether the person keeps `p` as one of their Macs rather than a project (`isRemoteAgent` in
/// src/logic.ts), so its name is their name for that Mac.
fn is_mac(p: &Project) -> bool {
    let plow_home = || {
        let mut parts = p.folder.trim_end_matches('/').rsplit('/');
        parts.next().is_some_and(|n| !n.is_empty())
            && parts.next() == Some("agents")
            && parts.next() == Some("Plow")
    };
    !p.is_local() && p.remote_agent.unwrap_or_else(plow_home)
}

/// Read every Mac `r` reaches, once each, and keep what was read. `this_mac` is this Mac's name;
/// `node`: how many agents its node runs, which no swarm lists; none when it didn't say, which leaves
/// this Mac's count unknown.
fn read(
    dir: &Path,
    r: &dyn Reach,
    projects: &[Project],
    this_mac: &str,
    node: Option<usize>,
    now: u64,
) -> io::Result<()> {
    let mut hosts: BTreeMap<&str, String> = BTreeMap::new();
    for p in projects.iter().filter(|p| !p.is_local()) {
        let host = p.kitchen.host.as_str();
        if is_mac(p) {
            hosts.insert(host, clean_name(&p.name));
        } else {
            hosts.entry(host).or_insert_with(|| name_of(host));
        }
    }
    let this_mac = match clean_name(this_mac) {
        n if n.is_empty() => "Mac".into(),
        n => n,
    };
    let all: Vec<(&str, String)> = std::iter::once((LOCAL, this_mac)).chain(hosts).collect();
    // one-shot: one bounded read-only probe per Mac
    let macs = std::thread::scope(|s| {
        let jobs: Vec<_> = all
            .into_iter()
            .map(|(host, name)| {
                s.spawn(move || {
                    let mut swarms = crate::fleet::agents(r, host);
                    if host == LOCAL {
                        swarms = swarms.zip(node).map(|(mut all, node)| {
                            all.entry(NODE.into()).or_default().working += node;
                            all
                        });
                    }
                    ReadMac {
                        host: host.into(),
                        name,
                        swarms,
                    }
                })
            })
            .collect();
        jobs.into_iter()
            .map(|j| j.join().expect("Mac probe thread"))
            .collect()
    });
    let yoke = match kept(dir).yoke {
        y if y.is_empty() => crate::dm::new_id("y"),
        y => y,
    };
    let kept = Kept {
        yoke,
        at: now,
        macs,
    };
    write(dir, READ, &kept)
}

fn write(dir: &Path, name: &str, what: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(what).map_err(io::Error::other)?;
    crate::yoked::pairing::write_atomic(dir, name, &bytes)
}

/// Whether the last read is old enough for another.
fn due(dir: &Path, now: u64) -> bool {
    now.abs_diff(kept(dir).at) >= EVERY_MS
}

/// Read this person's Macs again, once the last read is old.
pub fn tick(bridge: &crate::bridge::KitchenBridge) -> io::Result<()> {
    if !due(bridge.store().dir(), crate::chat::now_ms()) {
        return Ok(());
    }
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    let node = crate::node_local::live_agents(&crate::store::home())
        .map_err(|e| eprintln!("yoke: counting this Mac's node agents: {e}"))
        .map(|a| a.len())
        .ok();
    read(
        bridge.store().dir(),
        &crate::fleet::Live(bridge),
        &projects,
        &crate::control::computer_name(),
        node,
        crate::chat::now_ms(),
    )
}

/// List a Mac by hand, or change what it is for. A line in `macs-listed.jsonl` says how to undo it.
pub fn list(dir: &Path, name: &str, role: Option<String>) -> Result<Vec<Listed>, String> {
    let name = clean_name(name);
    if name.is_empty() {
        return Err("Type the Mac's name.".into());
    }
    let role = clean_role(role);
    change(dir, &name, Some(role))
}

/// Take a Mac listed by hand off the list.
pub fn unlist(dir: &Path, name: &str) -> Result<Vec<Listed>, String> {
    change(dir, name, None)
}

fn change(dir: &Path, name: &str, to: Option<Option<String>>) -> Result<Vec<Listed>, String> {
    // Two presses at once would each write over what the other added.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let failed = |e: io::Error| format!("Yoke couldn't save your list of Macs: {e}");
    let mut all = listed(dir).map_err(failed)?;
    let at = all.iter().position(|l| same(&l.name, name));
    let before = at.map(|i| all[i].clone());
    let after = to.map(|role| Listed {
        name: before.as_ref().map_or(name, |b| &b.name).into(),
        role,
    });
    if before == after {
        return Ok(all);
    }
    if after.is_some() && at.is_none() {
        // The host's app takes this many in all, those Yoke reaches included.
        let (_, shown) = own(dir, None, 0);
        if shown.len() >= MACS_MAX && !shown.iter().any(|m| same(&m.name, name)) {
            return Err(format!("Your projects can see {MACS_MAX} of your Macs."));
        }
    }
    match (at, after.clone()) {
        (Some(i), Some(l)) => all[i] = l,
        (Some(i), None) => drop(all.remove(i)),
        (None, Some(l)) => all.push(l),
        (None, None) => {}
    }
    let undo = match &before {
        Some(b) => serde_json::json!({ "list": b }),
        None => serde_json::json!({ "unlist": name }),
    };
    let line = serde_json::json!({
        "at": crate::chat::now_ms(),
        "before": before,
        "after": after,
        "undo": undo,
    });
    let log = || -> io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(LOG))?;
        io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
    };
    log().map_err(failed)?;
    write(dir, LISTED, &all).map_err(failed)?;
    Ok(all)
}

#[cfg(test)]
mod tests;
