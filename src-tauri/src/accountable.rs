//! Who is Accountable for a task: always a person (the host, or an admitted
//! Owner or Collaborator in the project's room), never an agent.
//!
//! The choice lives here, in Yoke's own folder, not in bd: agents write bd
//! directly with its command line, so anything kept in bd an agent could
//! change. Only the host's window sets it, through `set`, which refuses a
//! person or a setter that isn't one of the project's people. A member is kept
//! by id with their name, so two people who share a name are told apart; the
//! host, and picks from before ids, by name. Each change is a
//! line in `accountable.jsonl` with the name before it, so it can be undone.
//! A task with nothing set here falls back to its epic's, then its creator's
//! when that's a person, then whoever wrote the chat message it was filed
//! from, then the project's own Accountable person (kept under `PROJECT`)
//! while they may be, then the host's: the board works that out for the
//! page, and `person_for` for which of a room's members to tell.

use std::collections::{BTreeMap, HashMap};
use std::io::Write as _;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::arci_lists::Entry;
use crate::beads::Bead;
use crate::bridge::{BridgeError, Result};
use crate::chat::{Author, Role};
use crate::project_chat::FROM_SERVER;
use crate::room::{Member, RoomRole};
use crate::store::{read_json, write_json};

const FILE: &str = "accountable.json";
pub const LOG: &str = "accountable.jsonl";

/// Held across each read, change and write of the file, so two picks can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Project id → bead id → the person Accountable for it.
type Saved = BTreeMap<String, BTreeMap<String, Entry>>;

/// The people who may be Accountable, and may change who is: the host, then
/// each admitted Owner, Team lead or Collaborator. Viewers and agents are never here.
pub fn people(host: &str, members: &[Member]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |n: &str| {
        let n = n.trim();
        if !n.is_empty() && !out.iter().any(|p| p.eq_ignore_ascii_case(n)) {
            out.push(n.to_string());
        }
    };
    add(host);
    for m in members {
        if m.admitted
            && matches!(
                m.role,
                RoomRole::Owner | RoomRole::Lead | RoomRole::Collaborator
            )
        {
            add(&m.name);
        }
    }
    out
}

/// Who may be Accountable, one option each: the host by name, then each admitted Owner or
/// Collaborator by id, so two members who share a name are two options.
pub fn choices(host: &str, members: &[Member]) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    let host = host.trim();
    if !host.is_empty() {
        out.push(Entry::Name(host.into()));
    }
    for m in members {
        let name = m.name.trim();
        if !m.admitted
            || !matches!(
                m.role,
                RoomRole::Owner | RoomRole::Lead | RoomRole::Collaborator
            )
        {
            continue;
        }
        let listed = out.iter().any(|e| match e.id() {
            Some(id) => id == m.id,
            None => m.id.is_empty() && e.name().eq_ignore_ascii_case(name),
        });
        if name.is_empty() || listed {
            continue;
        }
        out.push(if m.id.is_empty() {
            Entry::Name(name.into())
        } else {
            Entry::Person {
                id: m.id.clone(),
                name: name.into(),
            }
        });
    }
    out
}

/// The member `id` in `project` was called `old` and is called `new` now: what they were
/// chosen for stays theirs, each a line in the log that says they were renamed. Their
/// role doesn't matter: as when only that changes, a Viewer's choices are kept and
/// count again once they may be Accountable. A pick from before ids, kept by name, is
/// left as it was when one of `others`, the rest of the project's people, goes by either
/// name: whose is whose couldn't be told.
pub fn renamed(
    dir: &Path,
    project: &str,
    id: &str,
    old: &str,
    new: &str,
    others: &[String],
) -> Result<()> {
    let is = |a: &str, b: &str| a.eq_ignore_ascii_case(b);
    let shared = others.iter().any(|p| is(p, old) || is(p, new));
    for (bead, pick) in saved(dir, project)? {
        let theirs = match &pick {
            Entry::Person { id: of, .. } => of == id,
            Entry::Name(name) => !shared && is(name, old),
        };
        if theirs {
            let after = Entry::Person {
                id: id.into(),
                name: new.into(),
            };
            record(
                dir,
                project,
                &bead,
                Some(after),
                new.into(),
                true,
                Expect::default(),
            )?;
        }
    }
    Ok(())
}

/// Bead id → who was chosen as Accountable for it, in `project`.
pub fn list(dir: &Path, project: &str) -> Result<BTreeMap<String, Entry>> {
    let mut picks = saved(dir, project)?;
    picks.remove(PROJECT);
    Ok(picks)
}

/// `list`, with the project's own pick under `PROJECT`.
pub fn saved(dir: &Path, project: &str) -> Result<BTreeMap<String, Entry>> {
    let saved: Saved = read_json(&dir.join(FILE))?.unwrap_or_default();
    Ok(saved.get(project).cloned().unwrap_or_default())
}

pub type MemberNames = BTreeMap<String, Vec<String>>;

pub(crate) fn name_key(name: &str) -> String {
    name.trim().to_lowercase()
}

/// Only fall back to a name for an older record that has no member id. A name means whoever has it
/// now; an earlier name counts only while no one has it and only one person has had it.
pub fn member_for_identity<'a>(
    members: impl IntoIterator<Item = &'a Member>,
    prior_names: &MemberNames,
    name: &str,
    id: Option<&str>,
) -> Option<&'a Member> {
    let members: Vec<_> = members.into_iter().filter(|m| m.admitted).collect();
    if let Some(id) = id.filter(|id| !id.is_empty()) {
        return members.into_iter().find(|m| m.id == id);
    }
    let name = name_key(name);
    if name.is_empty() {
        return None;
    }
    let one = |mut found: Vec<&'a Member>| (found.len() == 1).then(|| found.remove(0));
    let now: Vec<_> = members
        .iter()
        .copied()
        .filter(|m| name_key(&m.name) == name)
        .collect();
    if !now.is_empty() {
        return one(now);
    }
    let had: Vec<_> = (prior_names.iter())
        .filter(|(_, names)| names.iter().any(|n| name_key(n) == name))
        .collect();
    let person = one(members
        .into_iter()
        .filter(|m| had.iter().any(|(id, _)| **id == m.id))
        .collect())?;
    (had.len() == 1).then_some(person)
}

/// One person, to tell people apart: the host, a member by room id, or a name only when no
/// member id resolves from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PersonKey {
    Host,
    Member(String),
    Name(String),
}

impl PersonKey {
    /// Who wrote a message: the host, a member by room id, or a name when it came without one.
    pub(crate) fn of_author(who: &Author) -> PersonKey {
        match who.role {
            Role::Host => PersonKey::Host,
            _ if !who.id.is_empty() => PersonKey::Member(who.id.clone()),
            _ => PersonKey::Name(name_key(&who.name)),
        }
    }
}

/// Whether a name given without a room id is the host's.
fn is_host(host: &str, name: &str) -> bool {
    !name_key(host).is_empty() && name_key(name) == name_key(host)
}

/// The member `name` (or the room `id`) means among those who may be Accountable: a Viewer
/// never is.
fn accountable_member<'a>(
    members: &'a [Member],
    prior_names: &MemberNames,
    name: &str,
    id: Option<&str>,
) -> Option<&'a Member> {
    let eligible = members.iter().filter(|m| m.role != RoomRole::Viewer);
    member_for_identity(eligible, prior_names, name, id)
}

/// Whom `name` (with a room `id`, when known) means among those who may be Accountable.
pub fn person_key(
    host: &str,
    members: &[Member],
    prior_names: &MemberNames,
    name: &str,
    id: Option<&str>,
) -> PersonKey {
    if let Some(id) = id.filter(|id| !id.is_empty()) {
        return PersonKey::Member(id.to_string());
    }
    if is_host(host, name) {
        return PersonKey::Host;
    }
    match accountable_member(members, prior_names, name, None) {
        Some(m) => PersonKey::Member(m.id.clone()),
        None => PersonKey::Name(name_key(name)),
    }
}

/// The ids of the chat messages `text` cites as `msg-<id>`, in order, each whole: one read from the
/// project's server starts with [`FROM_SERVER`], and goes on with a UUID when it was sent from the
/// web app.
pub fn cited(text: &str) -> impl Iterator<Item = &str> {
    static CITED: LazyLock<Regex> = LazyLock::new(|| {
        let web = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
        Regex::new(&format!(
            r"\bmsg-({FROM_SERVER}{web}|(?:{FROM_SERVER})?[0-9A-Za-z]+)"
        ))
        .expect("valid")
    });
    CITED
        .captures_iter(text)
        .filter_map(|c| Some(c.get(1)?.as_str()))
}

/// Who is Accountable for a bead, with the Board's precedence. A host pick ends the search but
/// does not identify a member to notify, nor does a pick of a current name that two members have
/// had.
pub fn person_for<'a>(
    bead: &Bead,
    by_id: &HashMap<&str, &Bead>,
    chosen: &BTreeMap<String, Entry>,
    host: &str,
    members: &'a [Member],
    prior_names: &MemberNames,
    author: impl Fn(&str) -> Option<&'a Author>,
) -> Option<&'a Member> {
    enum Person<'a> {
        Host,
        Member(&'a Member),
        Unknown,
    }
    let person = |name: &str, id: Option<&str>| {
        if id.is_none() && is_host(host, name) {
            return Some(Person::Host);
        }
        accountable_member(members, prior_names, name, id).map(Person::Member)
    };
    // The task, its epic, and so on up.
    let mut line = vec![bead];
    while let Some(up) = (line.last()).and_then(|b| by_id.get(b.parent.as_deref()?)) {
        if line.iter().any(|b| b.id == up.id) {
            break;
        }
        line.push(up);
    }
    let eligible = |m: &&Member| m.admitted && m.role != RoomRole::Viewer;
    let picked = line.iter().find_map(|b| {
        let name = match chosen.get(&b.id)? {
            // Someone picked by id who may not be Accountable now leaves it to the default.
            Entry::Person { id, name } => return person(name, Some(id)),
            Entry::Name(name) => name,
        };
        let shared = || {
            members
                .iter()
                .filter(eligible)
                .any(|m| name_key(&m.name) == name_key(name))
        };
        person(name, None)
            .or_else(|| (!name_key(name).is_empty() && shared()).then_some(Person::Unknown))
    });
    let project = || {
        let pick = chosen.get(PROJECT)?;
        person(pick.name(), pick.id())
    };
    let accountable = picked.or_else(|| {
        line.iter().rev().find_map(|b| {
            let mut asked = cited(&b.description);
            // bd records the creator by name (its --actor), never by sign-in id.
            let creator = b.created_by.as_deref().and_then(|name| person(name, None));
            creator.or_else(|| {
                asked.find_map(|id| {
                    let by = author(id)?;
                    if by.role == Role::Host {
                        Some(Person::Host)
                    } else {
                        person(&by.name, (!by.id.is_empty()).then_some(by.id.as_str()))
                    }
                })
            })
        })
    });
    match accountable.or_else(project) {
        Some(Person::Member(m)) => Some(m),
        _ => None,
    }
}

/// Where a task's Accountable person comes from, as the Board names it (`AccountableFrom` in
/// src/accountableLogic.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Chosen,
    Epic,
    Creator,
    Message,
    /// The project's own Accountable person, picked in its details.
    Project,
    Host,
}

/// A task's default Accountable person, by name, and where it comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DefaultPerson {
    pub name: String,
    pub from: Source,
    /// Who that is, as it was resolved: a member found by room id keeps that id, so two
    /// members who share the name stay apart. Stays on this Mac.
    #[serde(skip)]
    pub key: PersonKey,
}

/// Who would be Accountable for `bead` without its own pick, with the Board's precedence
/// (`accountableFor` in src/accountableLogic.ts), and whether working it out read a cited
/// message: only then can a guest's copy of the chat, which may lack it, get it wrong.
pub fn default_for<'a>(
    bead: &Bead,
    by_id: &HashMap<&str, &Bead>,
    chosen: &BTreeMap<String, Entry>,
    host: &str,
    members: &'a [Member],
    prior_names: &MemberNames,
    author: impl Fn(&str) -> Option<&'a Author>,
) -> (DefaultPerson, bool) {
    let owner = || (host.to_string(), PersonKey::Host);
    let person = |name: &str, id: Option<&str>| -> Option<Found> {
        if id.is_none() && is_host(host, name) {
            return Some(owner());
        }
        accountable_member(members, prior_names, name, id)
            .map(|m| (m.name.clone(), PersonKey::Member(m.id.clone())))
    };
    let asked = |id: &str| {
        let by = author(id)?;
        if by.role == Role::Host {
            Some(owner())
        } else {
            person(&by.name, (!by.id.is_empty()).then_some(by.id.as_str()))
        }
    };
    // The host picked by name is the host's own default, not a pick.
    let project = (chosen.get(PROJECT))
        .filter(|p| p.id().is_some() || name_key(p.name()) != name_key(host))
        .and_then(|p| person(p.name(), p.id()));
    let walk = Walk {
        top: &bead.id,
        by_id,
        chosen,
        members,
        person: &person,
        asked: &asked,
        owner: &owner,
        project,
    };
    let mut cites = false;
    let found = walk.of(bead, &mut Vec::new(), &mut cites);
    (found, cites)
}

/// A person `default_for` found: the name to show, and who it is.
type Found = (String, PersonKey);

/// What `default_for` looks a task up with.
struct Walk<'w, 'b> {
    top: &'w str,
    by_id: &'w HashMap<&'b str, &'b Bead>,
    chosen: &'w BTreeMap<String, Entry>,
    members: &'w [Member],
    person: &'w dyn Fn(&str, Option<&str>) -> Option<Found>,
    asked: &'w dyn Fn(&str) -> Option<Found>,
    owner: &'w dyn Fn() -> Found,
    project: Option<Found>,
}

impl<'b> Walk<'_, 'b> {
    fn of(&self, t: &'b Bead, seen: &mut Vec<&'b str>, cites: &mut bool) -> DefaultPerson {
        let at = |(name, key): Found, from| DefaultPerson { name, from, key };
        seen.push(t.id.as_str());
        let picked = (t.id != self.top).then(|| self.chosen.get(&t.id)).flatten();
        if let Some(name) = picked.and_then(|p| (self.person)(p.name(), p.id())) {
            return at(name, Source::Chosen);
        }
        let pick = match picked {
            Some(Entry::Name(name)) => name.as_str(),
            _ => "",
        };
        // A pick of a current name that can't say whom it means (two have it) still stands.
        let shared = self.members.iter().find(|m| {
            m.admitted
                && m.role != RoomRole::Viewer
                && !name_key(pick).is_empty()
                && name_key(&m.name) == name_key(pick)
        });
        if let Some(m) = shared {
            return at(
                (m.name.clone(), PersonKey::Name(name_key(pick))),
                Source::Chosen,
            );
        }
        let epic = (t.parent.as_deref()).and_then(|id| self.by_id.get(id).copied());
        if let Some(epic) = epic.filter(|e| !seen.contains(&e.id.as_str())) {
            let up = self.of(epic, seen, cites);
            // An epic that only falls back to the project's default leaves the task its own creator
            // or message.
            if !matches!(up.from, Source::Project | Source::Host) {
                return at((up.name, up.key), Source::Epic);
            }
        }
        // bd records the creator by name (its --actor), never by sign-in id.
        if let Some(name) = t.created_by.as_deref().and_then(|n| (self.person)(n, None)) {
            return at(name, Source::Creator);
        }
        // The first cited message whose author can be Accountable.
        for id in cited(&t.description) {
            *cites = true;
            if let Some(name) = (self.asked)(id) {
                return at(name, Source::Message);
            }
        }
        match &self.project {
            Some(found) => at(found.clone(), Source::Project),
            None => at((self.owner)(), Source::Host),
        }
    }
}

/// Task and epic ids as people write them: `task-760w`, `epic-x2`, `task-760w.1`.
static NAMED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(task|epic)-([0-9A-Za-z]+(?:\.[0-9]+)*)\b").expect("valid"));

/// Whether `text` names a task or epic, so working out who asked for it is worth a look.
pub fn names_a_bead(text: &str) -> bool {
    NAMED.is_match(text)
}

/// The beads `text` names, each once. None when it names one that isn't among `beads`, or that two
/// of them could be.
pub fn beads_named<'b>(text: &str, beads: &'b [Bead]) -> Option<Vec<&'b Bead>> {
    let mut found: Vec<&Bead> = Vec::new();
    for m in NAMED.captures_iter(text) {
        let mut named = beads.iter().filter(|b| tail(b) == Some(&m[2]));
        let (Some(bead), None) = (named.next(), named.next()) else {
            return None;
        };
        if !found.iter().any(|b| b.id == bead.id) {
            found.push(bead);
        }
    }
    Some(found)
}

/// The part of a bead's id people write after `task-` or `epic-`.
fn tail(bead: &Bead) -> Option<&str> {
    bead.id.rsplit_once('-').map(|(_, tail)| tail)
}

/// `bead` as people write it, by its own kind.
pub fn shown(bead: &Bead) -> String {
    let kind = if bead.issue_type == "epic" {
        "epic"
    } else {
        "task"
    };
    format!("{kind}-{}", tail(bead).unwrap_or(&bead.id))
}

/// The task or epic whose id ends in `tail`, the part people write after `task-`.
fn with_tail<'b>(beads: &'b [Bead], tail: &str) -> Option<&'b Bead> {
    beads.iter().find(|b| self::tail(b) == Some(tail))
}

/// The first of `beads` that `text` names.
pub fn first_named<'b>(text: &str, beads: &'b [Bead]) -> Option<&'b Bead> {
    (NAMED.captures_iter(text)).find_map(|m| with_tail(beads, &m[2]))
}

/// The most tasks one ticket says this of; the rest are listed by id in one more line.
const MAX_ASKED: usize = 20;

/// For each task or epic `text` names that a person other than `asker` asked for or is
/// Accountable for, one line saying who asked for it, in which message, and who is
/// Accountable, for the ticket's preamble. Only facts: who asked is the first message the
/// bead's description cites that a person wrote; who is Accountable is its own pick, else its
/// default as the Board works it out. Nothing for an agent's or a scheduled review's message,
/// nor for a task the asker both asked for and is Accountable for.
#[allow(clippy::too_many_arguments)]
pub fn asked_lines<'a>(
    text: &str,
    asker: &Author,
    beads: &[Bead],
    chosen: &BTreeMap<String, Entry>,
    host: &str,
    members: &'a [Member],
    prior_names: &MemberNames,
    author: impl Fn(&str) -> Option<&'a Author>,
) -> Vec<String> {
    if !matches!(asker.role, Role::Host | Role::Guest) {
        return Vec::new();
    }
    let me = PersonKey::of_author(asker);
    // A guest whose message came without a room id is matched to a member by name.
    let same = |who: &PersonKey| {
        *who == me
            || (asker.role == Role::Guest && asker.id.is_empty())
                && (members.iter()).any(|m| {
                    *who == PersonKey::Member(m.id.clone())
                        && name_key(&m.name) == name_key(&asker.name)
                })
    };
    let by_id: HashMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut seen = Vec::new();
    let mut lines = Vec::new();
    let mut more = Vec::new();
    for m in NAMED.captures_iter(text) {
        let Some(bead) = with_tail(beads, &m[2]) else {
            continue;
        };
        if seen.contains(&bead.id) {
            continue;
        }
        seen.push(bead.id.clone());
        let asked = cited(&bead.description).find_map(|id| {
            let by = author(id).filter(|a| matches!(a.role, Role::Host | Role::Guest))?;
            Some((by, format!("msg-{id}")))
        });
        let (accountable, who) = match chosen.get(&bead.id) {
            Some(pick) => (
                pick.name().to_string(),
                person_key(host, members, prior_names, pick.name(), pick.id()),
            ),
            None => {
                let (found, _) =
                    default_for(bead, &by_id, chosen, host, members, prior_names, &author);
                (found.name, found.key)
            }
        };
        let asked_by_other =
            (asked.as_ref()).is_some_and(|(by, _)| !same(&PersonKey::of_author(by)));
        if !asked_by_other && same(&who) {
            continue;
        }
        // Written by the bead's own kind, whatever the message called it.
        let kind = if bead.issue_type == "epic" {
            "epic"
        } else {
            "task"
        };
        let shown = format!("{kind}-{}", &m[2]);
        if lines.len() == MAX_ASKED {
            more.push(shown);
            continue;
        }
        let accountable = if name_key(&accountable).is_empty() {
            "no one".to_string()
        } else {
            accountable
        };
        lines.push(match asked {
            Some((by, msg)) => {
                let by = if by.role == Role::Host {
                    host
                } else {
                    &by.name
                };
                let by = if name_key(by).is_empty() {
                    "someone"
                } else {
                    by
                };
                format!("{shown} was asked for by {by} in {msg}; {accountable} is Accountable.")
            }
            None => format!("{accountable} is Accountable for {shown}."),
        });
    }
    if !more.is_empty() {
        lines.push(format!(
            "Someone else also asked for or is Accountable for {}; read their beads for who.",
            more.join(", ")
        ));
    }
    lines
}

/// One change of who is Accountable for a task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub at: u64,
    pub by: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// The member id of `before` and of `after`, for one kept by id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_id: Option<String>,
    /// The same person, who goes by another name now.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub renamed: bool,
}

/// A line of `accountable.jsonl`.
#[derive(Serialize, Deserialize)]
struct Logged {
    project: String,
    bead: String,
    #[serde(flatten)]
    change: Change,
}

/// Make the member `id`, or with none whoever is called `name`, Accountable for `bead`, as
/// `by`; no id and an empty name go back to the default. Both must be among `choices`: an
/// agent can neither be chosen nor choose. A name the host has means the host, and a name two
/// members share is kept as that name, since which of them is meant can't be told. The task's
/// choice before and after, read under the same lock: the same when nothing changed. With
/// `expect` ("" for the default), nothing changes unless the task's choice is still that one,
/// so a change from a stale view, or an Undo, never takes away one someone made since.
#[allow(clippy::too_many_arguments)]
pub fn set(
    dir: &Path,
    project: &str,
    bead: &str,
    name: &str,
    id: Option<&str>,
    by: &str,
    choices: &[Entry],
    expect: Expect,
) -> Result<Changed> {
    crate::beads::check_bead_id(bead)?;
    let (after, by) = resolve(name, id, by, choices)?;
    record(dir, project, bead, after, by, false, expect)
}

/// Whom `name` (or the member `id`) means among `choices`, None for the default, and the name
/// `by` goes by there; refused unless both are among them.
fn resolve(
    name: &str,
    id: Option<&str>,
    by: &str,
    choices: &[Entry],
) -> Result<(Option<Entry>, String)> {
    let by = (choices.iter())
        .find(|c| c.name().eq_ignore_ascii_case(by.trim()))
        .map(|c| c.name().to_string())
        .ok_or_else(|| {
            BridgeError::Invalid(
                "only an Admin or Collaborator can change who is Accountable".into(),
            )
        })?;
    let refused = || {
        BridgeError::Invalid(format!(
            "{} can't be Accountable: only the project's people can",
            name.trim()
        ))
    };
    let after = match id.filter(|id| !id.is_empty()) {
        Some(id) => Some(
            (choices.iter())
                .find(|c| c.id() == Some(id))
                .cloned()
                .ok_or_else(refused)?,
        ),
        None if name.trim().is_empty() => None,
        None => {
            let named: Vec<&Entry> = (choices.iter())
                .filter(|c| c.name().eq_ignore_ascii_case(name.trim()))
                .collect();
            match named[..] {
                [] => return Err(refused()),
                [one] => Some(one.clone()),
                // The host is listed first, and keeps their own name.
                [first, ..] if first.id().is_none() => Some(first.clone()),
                [first, ..] => Some(Entry::Name(first.name().into())),
            }
        }
    };
    Ok((after, by))
}

/// Where a project's own Accountable person is kept, beside its tasks' picks: no bead has an
/// empty id. Being kept there, a rename and the log treat it as they do a task's pick.
pub const PROJECT: &str = "";

/// Who answers for everything done in a project, agents' actions included.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectAccountable {
    pub name: String,
    /// Their member id, for a member picked by id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// False while it is the host by default, nobody having picked anyone.
    pub chosen: bool,
}

/// Who answers for `chosen`'s project: the person picked in its details while they are still
/// among `choices` (the host, or an admitted Owner or Collaborator), under the name they have
/// now; otherwise the host. A pick of someone who left or became a Viewer is kept, and counts
/// again if they come back as an Owner or Collaborator, until a change replaces it (an Undo of
/// that change puts back the project owner, as the window showed it, not the dormant pick).
pub fn project_accountable(
    chosen: &BTreeMap<String, Entry>,
    host: &str,
    choices: &[Entry],
) -> ProjectAccountable {
    let found = chosen.get(PROJECT).and_then(|pick| {
        choices.iter().find(|c| match pick.id() {
            Some(id) => c.id() == Some(id),
            None => c.id().is_none() && c.name().eq_ignore_ascii_case(pick.name()),
        })
    });
    match found {
        Some(c) => ProjectAccountable {
            name: c.name().into(),
            id: c.id().map(str::to_string),
            chosen: true,
        },
        None => ProjectAccountable {
            name: host.trim().into(),
            id: None,
            chosen: false,
        },
    }
}

/// What the host's window shows of `project`'s own Accountable person: who it is now, whom the
/// host may name instead, and the change count to send back with a change.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectView {
    pub now: ProjectAccountable,
    pub choices: Vec<Entry>,
    pub version: usize,
}

pub fn project_view(
    dir: &Path,
    project: &str,
    host: &str,
    members: &[Member],
) -> Result<ProjectView> {
    let choices = choices(host, members);
    Ok(ProjectView {
        now: project_accountable(&saved(dir, project)?, host, &choices),
        choices,
        version: project_version(dir, project)?,
    })
}

/// What a window is told after a change of a project's Accountable person: the view after it,
/// and who it was before, all from the change itself (read under one lock), so the count an Undo
/// sends back is the change's and an Undo never lands over a change made in between.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectChange {
    #[serde(flatten)]
    pub view: ProjectView,
    pub before: ProjectAccountable,
}

pub fn project_change(changed: Changed, host: &str, choices: Vec<Entry>) -> ProjectChange {
    let shown = |pick: Option<Entry>| {
        let pick: BTreeMap<String, Entry> =
            pick.map(|e| (PROJECT.to_string(), e)).into_iter().collect();
        project_accountable(&pick, host, &choices)
    };
    ProjectChange {
        before: shown(changed.before),
        view: ProjectView {
            now: shown(changed.after),
            version: changed.version,
            choices: choices.clone(),
        },
    }
}

/// How many changes `project`'s own Accountable person has had: a window sends back the count
/// it read, so a change from a stale view, or an Undo after a newer change, changes nothing.
pub fn project_version(dir: &Path, project: &str) -> Result<usize> {
    Ok(history(dir, project, PROJECT)?.len())
}

/// Make the member `id`, or with none whoever is called `name`, Accountable for all of
/// `project`, as `by` (the member `by_id`, or the host with none); picking the host, or an
/// empty name, goes back to the default. Only the host or whoever is Accountable now may
/// change it, a member known by id, and only to one of `choices`. Nothing changes unless the
/// project has had `version` changes.
#[allow(clippy::too_many_arguments)]
pub fn set_project(
    dir: &Path,
    project: &str,
    name: &str,
    id: Option<&str>,
    by: &str,
    by_id: Option<&str>,
    host: &str,
    choices: &[Entry],
    version: usize,
) -> Result<Changed> {
    let now = project_accountable(&saved(dir, project)?, host, choices);
    let same = |a: &str, b: &str| !a.trim().is_empty() && a.trim().eq_ignore_ascii_case(b.trim());
    let by_ok = match (by_id.filter(|i| !i.is_empty()), now.id.as_deref()) {
        (None, _) if same(host, by) => true,
        (Some(by_id), Some(id)) => now.chosen && by_id == id,
        _ => false,
    };
    if !by_ok {
        return Err(BridgeError::Invalid(format!(
            "only the project owner or {} can change who is Accountable for this project",
            now.name
        )));
    }
    let (after, by) = resolve(name, id, by, choices)?;
    let is_host = |e: &Entry| e.id().is_none() && e.name().eq_ignore_ascii_case(host.trim());
    let after = after.filter(|e| !is_host(e));
    let expect = Expect {
        version: Some(version),
        ..Expect::default()
    };
    record(dir, project, PROJECT, after, by, false, expect)
}

/// What a window expects of a task's choice before changing it.
#[derive(Debug, Default, Clone, Copy)]
pub struct Expect<'a> {
    /// Who it showed ("" for the default): a pick from a stale view changes nothing.
    pub shown: Option<&'a str>,
    /// The member id of who it showed, for one picked by id; without it `shown` is matched by
    /// name, as a window from before ids sends it.
    pub shown_id: Option<&'a str>,
    /// How many changes the task had then, from the change being undone: an Undo changes
    /// nothing if any change came after it, even one back to the same person.
    pub version: Option<usize>,
}

/// A task's choice before and after a change (the same when nothing changed), and how many
/// changes it has had since then, read under the same lock.
#[derive(Debug, Clone, PartialEq)]
pub struct Changed {
    pub before: Option<Entry>,
    pub after: Option<Entry>,
    pub version: usize,
}

/// Why a change is refused when the task's choice isn't what the window expected. It names no
/// one: the window reads who it is now.
pub const CHANGED_SINCE: &str = "Someone changed who is Accountable since";

/// Keep `after` as the person Accountable for `bead`, or the default when there is
/// none, and log it as `by`'s change, if the task is still as `expect` says.
fn record(
    dir: &Path,
    project: &str,
    bead: &str,
    after: Option<Entry>,
    by: String,
    renamed: bool,
    expect: Expect,
) -> Result<Changed> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    let mut saved: Saved = read_json(&path)?.unwrap_or_default();
    let beads = saved.entry(project.to_string()).or_default();
    let version = history(dir, project, bead)?.len();
    let shown_now = |shown: &str| match expect.shown_id {
        Some(id) => beads.get(bead).and_then(Entry::id) == Some(id),
        None => (beads.get(bead).map_or("", Entry::name)).eq_ignore_ascii_case(shown.trim()),
    };
    if expect.shown.is_some_and(|s| !shown_now(s)) || expect.version.is_some_and(|v| v != version) {
        return Err(BridgeError::Invalid(CHANGED_SINCE.into()));
    }
    let before = match &after {
        Some(a) => beads.insert(bead.to_string(), a.clone()),
        None => beads.remove(bead),
    };
    if before == after {
        return Ok(Changed {
            before,
            after,
            version,
        });
    }
    if beads.is_empty() {
        saved.remove(project);
    }
    write_json(&path, &saved)?;
    let line = serde_json::to_string(&Logged {
        project: project.to_string(),
        bead: bead.to_string(),
        change: Change {
            at: crate::chat::now_ms(),
            by,
            before: before.as_ref().map(|e| e.name().to_string()),
            after: after.as_ref().map(|e| e.name().to_string()),
            before_id: before.as_ref().and_then(Entry::id).map(str::to_string),
            after_id: after.as_ref().and_then(Entry::id).map(str::to_string),
            renamed,
        },
    })
    .map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(Changed {
        before,
        after,
        version: version + 1,
    })
}

/// Every change of who is Accountable for `bead` in `project`, oldest first. A line that
/// doesn't read as one (a torn write) is skipped.
pub fn history(dir: &Path, project: &str, bead: &str) -> Result<Vec<Change>> {
    let text = match std::fs::read_to_string(dir.join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    Ok(text
        .lines()
        .filter_map(|l| serde_json::from_str::<Logged>(l).ok())
        .filter(|l| l.project == project && l.bead == bead)
        .map(|l| l.change)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(name: &str, role: RoomRole, admitted: bool) -> Member {
        Member {
            id: name.to_lowercase(),
            name: name.into(),
            admitted,
            role,
            ..Default::default()
        }
    }

    /// A pick by name, as a window from before ids makes it.
    fn set(
        dir: &Path,
        project: &str,
        bead: &str,
        name: &str,
        by: &str,
        choices: &[Entry],
        expect: Expect,
    ) -> Result<Changed> {
        super::set(dir, project, bead, name, None, by, choices, expect)
    }

    #[test]
    fn a_team_lead_may_be_accountable_as_a_collaborator_may() {
        let members = [
            member("Lee", RoomRole::Lead, true),
            member("Ben", RoomRole::Collaborator, true),
            member("Cy", RoomRole::Viewer, true),
            member("Lou", RoomRole::Lead, false),
        ];
        assert_eq!(super::people("DROdio", &members), ["DROdio", "Lee", "Ben"]);
    }

    fn people_here() -> Vec<Entry> {
        choices(
            "DROdio",
            &[
                member("Ana", RoomRole::Owner, true),
                member("Ben", RoomRole::Collaborator, true),
                member("Cy", RoomRole::Viewer, true),
                member("Dee", RoomRole::Owner, false),
            ],
        )
    }

    #[test]
    fn a_message_read_from_the_projects_server_says_who_asked_too() {
        let members = [member("Ana", RoomRole::Owner, true)];
        let ana = Author::guest(&members[0].id, "Ana");
        let host = Author {
            name: "Dan".into(),
            role: Role::Host,
            ..Default::default()
        };
        let (none, chosen) = (MemberNames::new(), BTreeMap::new());
        // Sent from a Mac, and from the web app.
        for msg in ["s-01ANA", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"] {
            let bead: Bead = serde_json::from_value(serde_json::json!({
                "id": "yoke-ex1", "title": "Export", "status": "open", "priority": 2,
                "issue_type": "task", "description": format!("From msg-{msg}: make it a CSV."),
            }))
            .unwrap();
            let author = |id: &str| (id == msg).then_some(&ana);
            let by_id = HashMap::from([("yoke-ex1", &bead)]);
            let beads = std::slice::from_ref(&bead);
            assert_eq!(
                asked_lines("task-ex1", &host, beads, &chosen, "Dan", &members, &none, author),
                [format!(
                    "task-ex1 was asked for by Ana in msg-{msg}; Ana is Accountable."
                )]
            );
            let told = person_for(&bead, &by_id, &chosen, "Dan", &members, &none, author);
            assert_eq!(told.map(|m| m.name.as_str()), Some("Ana"));
            let (d, cites) = default_for(&bead, &by_id, &chosen, "Dan", &members, &none, author);
            assert_eq!(
                (d.name.as_str(), d.from, cites),
                ("Ana", Source::Message, true)
            );
        }
    }

    #[test]
    fn a_ticket_naming_someone_elses_task_says_who_asked_and_who_is_accountable() {
        let bead = |id: &str, description: &str| -> Bead {
            serde_json::from_value(serde_json::json!({
                "id": id, "title": "Export", "status": "open", "priority": 2,
                "issue_type": "task", "description": description,
            }))
            .unwrap()
        };
        let beads = vec![
            bead("yoke-ex1", "From msg-01ANA: make the export a CSV."),
            bead("yoke-ex2", "From msg-01HOST: the export should be a PDF."),
            bead("yoke-ex2.1", "No message cited."),
        ];
        let members = vec![
            member("Ana", RoomRole::Owner, true),
            member("Ben", RoomRole::Collaborator, true),
        ];
        let ana = Author::guest("ana", "Ana");
        let ben = Author::guest("ben", "Ben");
        let host = Author {
            name: "Dan".into(),
            role: Role::Host,
            ..Default::default()
        };
        let authors = HashMap::from([("01ANA", ana.clone()), ("01HOST", host.clone())]);
        let none = MemberNames::new();
        let chosen = BTreeMap::new();
        let lines = |text: &str, by: &Author| {
            asked_lines(text, by, &beads, &chosen, "Dan", &members, &none, |id| {
                authors.get(id)
            })
        };
        // A guest names the host's task, and the host a guest's.
        assert_eq!(
            lines("Make task-ex2 a CSV too", &ana),
            ["task-ex2 was asked for by Dan in msg-01HOST; Dan is Accountable."]
        );
        assert_eq!(
            lines("What about task-ex1?", &host),
            ["task-ex1 was asked for by Ana in msg-01ANA; Ana is Accountable."]
        );
        // Another guest, and a child task with no cited message, which falls to the host.
        assert_eq!(
            lines("task-ex1 and task-ex2.1, and task-ex1 again", &ben),
            [
                "task-ex1 was asked for by Ana in msg-01ANA; Ana is Accountable.",
                "Dan is Accountable for task-ex2.1."
            ]
        );
        // The same person asked for it and is Accountable: nothing to say.
        assert!(lines("Change task-ex1 to TSV", &ana).is_empty());
        assert!(lines("Change task-ex2 and task-ex2.1", &host).is_empty());
        // A pick of someone else is still said, even to the one who asked.
        let picked = BTreeMap::from([("yoke-ex1".to_string(), Entry::Name("Ben".into()))]);
        assert_eq!(
            asked_lines(
                "task-ex1",
                &ana,
                &beads,
                &picked,
                "Dan",
                &members,
                &none,
                |id| { authors.get(id) }
            ),
            ["task-ex1 was asked for by Ana in msg-01ANA; Ben is Accountable."]
        );
        // Two members called Ana are told apart by the pick's room id.
        let two = [members.clone(), vec![member("Ana", RoomRole::Owner, true)]].concat();
        let two = [
            &two[..2],
            &[Member {
                id: "ana2".into(),
                ..two[2].clone()
            }],
        ]
        .concat();
        let other_ana = BTreeMap::from([(
            "yoke-ex1".to_string(),
            Entry::Person {
                id: "ana2".into(),
                name: "Ana".into(),
            },
        )]);
        assert_eq!(
            asked_lines(
                "task-ex1",
                &ana,
                &beads,
                &other_ana,
                "Dan",
                &two,
                &none,
                |id| { authors.get(id) }
            ),
            ["task-ex1 was asked for by Ana in msg-01ANA; Ana is Accountable."]
        );
        // ...and the Ana it is picked by id is the one asking: nothing to say.
        let her_own = BTreeMap::from([(
            "yoke-ex1".to_string(),
            Entry::Person {
                id: "ana".into(),
                name: "Ana".into(),
            },
        )]);
        assert!(asked_lines(
            "task-ex1",
            &ana,
            &beads,
            &her_own,
            "Dan",
            &two,
            &none,
            |id| { authors.get(id) }
        )
        .is_empty());
        // With no pick, the default found by her message's room id is that Ana, not her name.
        let ana2 = Author::guest("ana2", "Ana");
        let default_lines = |by: &Author| {
            asked_lines("task-ex1", by, &beads, &chosen, "Dan", &two, &none, |id| {
                authors.get(id)
            })
        };
        assert!(default_lines(&ana).is_empty());
        assert_eq!(
            default_lines(&ana2),
            ["task-ex1 was asked for by Ana in msg-01ANA; Ana is Accountable."]
        );
        // A child with no message of its own takes its epic's default, room id and all.
        let mut child = bead("yoke-ex1.1", "No message cited.");
        child.parent = Some("yoke-ex1".into());
        let family = [beads[0].clone(), child];
        let child_lines = |by: &Author, chosen: &BTreeMap<String, Entry>| {
            asked_lines(
                "task-ex1.1",
                by,
                &family,
                chosen,
                "Dan",
                &two,
                &none,
                |id| authors.get(id),
            )
        };
        assert!(child_lines(&ana, &chosen).is_empty());
        assert_eq!(
            child_lines(&ana2, &chosen),
            ["Ana is Accountable for task-ex1.1."]
        );
        // The epic picked by a name both have can't say which Ana: each of them is told.
        let by_name = BTreeMap::from([("yoke-ex1".to_string(), Entry::Name("Ana".into()))]);
        for asker in [&ana, &ana2] {
            assert_eq!(
                child_lines(asker, &by_name),
                ["Ana is Accountable for task-ex1.1."]
            );
        }
        // An epic is written as one, whatever the message called it.
        let mut epic = bead("yoke-ep1", "From msg-01ANA: exports.");
        epic.issue_type = "epic".into();
        assert_eq!(
            asked_lines(
                "task-ep1",
                &host,
                &[epic],
                &chosen,
                "Dan",
                &members,
                &none,
                |id| { authors.get(id) }
            ),
            ["epic-ep1 was asked for by Ana in msg-01ANA; Ana is Accountable."]
        );
        // At most 20 lines, then one naming the rest.
        let many: Vec<Bead> = (0..23)
            .map(|i| bead(&format!("yoke-m{i}"), "From msg-01ANA."))
            .collect();
        let text: String = (0..23).map(|i| format!("task-m{i} ")).collect();
        let said = asked_lines(&text, &host, &many, &chosen, "Dan", &members, &none, |id| {
            authors.get(id)
        });
        assert_eq!(said.len(), 21);
        assert_eq!(
            said[20],
            "Someone else also asked for or is Accountable for task-m20, task-m21, task-m22; read their beads for who."
        );
        assert!(!names_a_bead("a subtask-y and a microtask-z"));
        assert!(names_a_bead("see task-760w.1") && names_a_bead("(epic-x2)"));
        // An agent's message, and a task the project doesn't have, get nothing.
        let agent = Author {
            name: "lark".into(),
            role: Role::Agent,
            ..Default::default()
        };
        assert!(lines("task-ex1", &agent).is_empty());
        assert!(lines("task-zz9", &ben).is_empty());
    }

    #[test]
    fn who_is_accountable_is_who_the_board_says() {
        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/task-changes.json")).unwrap();
        let of = |key: &str| shared[key].clone();
        let tasks: Vec<Bead> = serde_json::from_value(of("tasks")).unwrap();
        let chosen = serde_json::from_value(of("chosen")).unwrap();
        let host: String = serde_json::from_value(of("host")).unwrap();
        let people: Vec<String> = serde_json::from_value(of("people")).unwrap();
        let mut members: Vec<Member> = (people.iter().filter(|p| **p != host))
            .map(|p| member(p, RoomRole::Collaborator, true))
            .collect();
        members.push(member("Cy", RoomRole::Viewer, true));
        let authors: HashMap<&str, Author> = (shared["messages"].as_object().unwrap().iter())
            .map(|(id, name)| {
                let name = name.as_str().unwrap();
                let role = if name == host {
                    Role::Host
                } else {
                    Role::Guest
                };
                let author = Author {
                    name: name.into(),
                    role,
                    ..Default::default()
                };
                (id.as_str(), author)
            })
            .collect();
        let by_id = tasks.iter().map(|b| (b.id.as_str(), b)).collect();
        let none = MemberNames::new();
        let author = |id: &str| authors.get(id);
        // As the host left it, then with a project's own Accountable person to fall back to.
        for (chosen, expected) in with_project(&shared, chosen, "accountable") {
            let of = |b| {
                person_for(b, &by_id, &chosen, &host, &members, &none, author)
                    .map_or("Dan", |m| m.name.as_str())
            };
            let found: BTreeMap<_, _> = tasks.iter().map(|b| (&b.id, of(b))).collect();
            assert_eq!(serde_json::json!(found), expected);
        }
    }

    /// The fixture's picks with what they should come to, then the same with its project's pick.
    fn with_project(
        shared: &serde_json::Value,
        chosen: BTreeMap<String, Entry>,
        key: &str,
    ) -> [(BTreeMap<String, Entry>, serde_json::Value); 2] {
        let case = &shared["with_project"];
        let mut with = chosen.clone();
        with.insert(PROJECT.into(), case["project"].as_str().unwrap().into());
        [(chosen, shared[key].clone()), (with, case[key].clone())]
    }

    #[test]
    fn a_default_that_turns_on_a_cited_message_is_the_boards() {
        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/task-changes.json")).unwrap();
        let of = |key: &str| shared[key].clone();
        let tasks: Vec<Bead> = serde_json::from_value(of("tasks")).unwrap();
        let chosen = serde_json::from_value(of("chosen")).unwrap();
        let host: String = serde_json::from_value(of("host")).unwrap();
        let people: Vec<String> = serde_json::from_value(of("people")).unwrap();
        let mut members: Vec<Member> = (people.iter().filter(|p| **p != host))
            .map(|p| member(p, RoomRole::Collaborator, true))
            .collect();
        members.push(member("Cy", RoomRole::Viewer, true));
        let authors: HashMap<&str, Author> = (shared["messages"].as_object().unwrap().iter())
            .map(|(id, name)| {
                let name = name.as_str().unwrap();
                let role = if name == host {
                    Role::Host
                } else {
                    Role::Guest
                };
                let author = Author {
                    name: name.into(),
                    role,
                    ..Default::default()
                };
                (id.as_str(), author)
            })
            .collect();
        let by_id = tasks.iter().map(|b| (b.id.as_str(), b)).collect();
        let none = MemberNames::new();
        for (chosen, expected) in with_project(&shared, chosen, "defaults") {
            let found: BTreeMap<_, _> = tasks
                .iter()
                .filter_map(|b| {
                    let (d, cites) =
                        default_for(b, &by_id, &chosen, &host, &members, &none, |id| {
                            authors.get(id)
                        });
                    cites.then(|| (b.id.clone(), d))
                })
                .collect();
            assert_eq!(serde_json::json!(found), expected);
        }
    }

    #[test]
    fn a_pick_of_a_name_two_members_share_stands_but_tells_neither() {
        let sam = |id: &str| Member {
            id: id.into(),
            ..member("Sam", RoomRole::Collaborator, true)
        };
        let members = [sam("s1"), sam("s2"), member("Ben", RoomRole::Owner, true)];
        let bead: Bead =
            serde_json::from_value(serde_json::json!({"id": "t", "created_by": "Ben"})).unwrap();
        let by_id = HashMap::from([("t", &bead)]);
        let pick = |name: &str| BTreeMap::from([("t".to_string(), Entry::from(name))]);
        let none = MemberNames::new();
        let of = |chosen| person_for(&bead, &by_id, &chosen, "Dan", &members, &none, |_| None);
        assert!(of(pick("sam")).is_none());
        assert_eq!(of(pick("Zoe")).map(|m| m.id.as_str()), Some("ben"));
    }

    #[test]
    fn two_members_who_share_a_name_are_two_choices_and_a_pick_keeps_which_one() {
        let dir = tempfile::tempdir().unwrap();
        let sam = |id: &str| Member {
            id: id.into(),
            ..member("Sam", RoomRole::Collaborator, true)
        };
        let members = [sam("s1"), sam("s2"), member("Ben", RoomRole::Owner, true)];
        let ppl = choices("Dan", &members);
        let listed: Vec<_> = ppl.iter().map(|e| (e.name(), e.id())).collect();
        assert_eq!(
            listed,
            [
                ("Dan", None),
                ("Sam", Some("s1")),
                ("Sam", Some("s2")),
                ("Ben", Some("ben"))
            ]
        );
        let bead: Bead =
            serde_json::from_value(serde_json::json!({"id": "t", "created_by": "Ben"})).unwrap();
        let by_id = HashMap::from([("t", &bead)]);
        let none = MemberNames::new();
        let pick = |name: &str, id: Option<&str>, expect: Expect| {
            super::set(dir.path(), "p", "t", name, id, "Dan", &ppl, expect)
        };
        for id in ["s1", "s2"] {
            pick("Sam", Some(id), Expect::default()).unwrap();
            let chosen = list(dir.path(), "p").unwrap();
            assert_eq!(chosen["t"].id(), Some(id));
            let found = person_for(&bead, &by_id, &chosen, "Dan", &members, &none, |_| None);
            assert_eq!(found.map(|m| m.id.as_str()), Some(id));
        }
        let ids: Vec<_> = (history(dir.path(), "p", "t").unwrap().into_iter())
            .map(|c| (c.before_id, c.after_id))
            .collect();
        let id = |s: &str| Some(s.to_string());
        assert_eq!(ids, [(None, id("s1")), (id("s1"), id("s2"))]);
        // A window that still shows the other Sam changes nothing.
        let stale = Expect {
            shown: Some("Sam"),
            shown_id: Some("s1"),
            version: None,
        };
        assert!(pick("", None, stale).is_err());
        assert!(pick("Sam", Some("s9"), Expect::default()).is_err());
        // A name alone, from a window from before ids, can't say which Sam it means.
        pick("sam", None, Expect::default()).unwrap();
        assert_eq!(list(dir.path(), "p").unwrap()["t"], Entry::from("Sam"));
        // One no one shares is kept with their id.
        pick("ben", None, Expect::default()).unwrap();
        assert_eq!(list(dir.path(), "p").unwrap()["t"].id(), Some("ben"));
    }

    #[test]
    fn someone_new_who_takes_a_name_another_member_gave_up_is_the_one_it_means() {
        let samuel = Member {
            id: "m1".into(),
            ..member("Samuel", RoomRole::Collaborator, true)
        };
        let sam = Member {
            id: "m3".into(),
            ..member("Sam", RoomRole::Collaborator, true)
        };
        let members = [samuel, sam];
        let earlier = MemberNames::from([("m1".to_string(), vec!["Sam".to_string()])]);
        let bead: Bead =
            serde_json::from_value(serde_json::json!({"id": "t", "created_by": "Sam"})).unwrap();
        let by_id = HashMap::from([("t", &bead)]);
        let of = |chosen: &BTreeMap<String, Entry>| {
            person_for(&bead, &by_id, chosen, "Dan", &members, &earlier, |_| None)
                .map(|m| m.id.as_str())
        };
        assert_eq!(
            of(&BTreeMap::from([("t".into(), "Sam".into())])),
            Some("m3")
        );
        assert_eq!(of(&BTreeMap::new()), Some("m3"));
        // A name only an earlier one is still theirs.
        let both = MemberNames::from([("m1".to_string(), vec!["Samwise".to_string()])]);
        let had = member_for_identity(&members, &both, "samwise", None);
        assert_eq!(had.map(|m| m.id.as_str()), Some("m1"));
    }

    #[test]
    fn only_the_host_and_admitted_owners_and_collaborators_are_people() {
        let names: Vec<_> = people_here().iter().map(|e| e.name().to_string()).collect();
        assert_eq!(names, ["DROdio", "Ana", "Ben"]);
        let members = [
            member("Ana", RoomRole::Owner, true),
            member("Ben", RoomRole::Collaborator, true),
        ];
        assert_eq!(people("DROdio", &members), ["DROdio", "Ana", "Ben"]);
    }

    #[test]
    fn a_person_sets_it_and_each_change_is_logged_with_the_one_before() {
        let dir = tempfile::tempdir().unwrap();
        let ppl = people_here();
        set(
            dir.path(),
            "p",
            "demo-1",
            "ana",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        assert_eq!(
            list(dir.path(), "p")
                .unwrap()
                .get("demo-1")
                .map(Entry::name),
            Some("Ana")
        );
        set(
            dir.path(),
            "p",
            "demo-1",
            "",
            "Ben",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        assert!(list(dir.path(), "p").unwrap().is_empty());
        let log = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["after"], "Ana");
        assert_eq!(lines[0]["before"], serde_json::Value::Null);
        assert_eq!(lines[1]["by"], "Ben");
        assert_eq!(lines[1]["before"], "Ana");
    }

    #[test]
    fn a_tasks_history_is_its_own_changes_in_order_past_a_torn_line() {
        let dir = tempfile::tempdir().unwrap();
        assert!(history(dir.path(), "p", "demo-1").unwrap().is_empty());
        let ppl = people_here();
        set(
            dir.path(),
            "p",
            "demo-1",
            "Ana",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        set(
            dir.path(),
            "p",
            "demo-2",
            "Ben",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        set(
            dir.path(),
            "q",
            "demo-1",
            "Ben",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(dir.path().join(LOG))
            .and_then(|mut f| write!(f, "{{\"at\":1,\"proj"))
            .unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(dir.path().join(LOG))
            .and_then(|mut f| writeln!(f))
            .unwrap();
        set(
            dir.path(),
            "p",
            "demo-1",
            "",
            "Ben",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        let got: Vec<_> = history(dir.path(), "p", "demo-1")
            .unwrap()
            .into_iter()
            .map(|c| (c.by, c.before, c.after))
            .collect();
        assert_eq!(
            got,
            [
                ("DROdio".to_string(), None, Some("Ana".to_string())),
                ("Ben".to_string(), Some("Ana".to_string()), None),
            ]
        );
    }

    #[test]
    fn an_agent_can_neither_be_made_accountable_nor_change_who_is() {
        let dir = tempfile::tempdir().unwrap();
        let ppl = people_here();
        set(
            dir.path(),
            "p",
            "demo-1",
            "Ana",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        // An agent named as Accountable, by a person.
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "cl-106",
            "DROdio",
            &ppl,
            Expect::default()
        )
        .is_err());
        // An agent, or a Viewer, changing it.
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "Ben",
            "cl-106",
            &ppl,
            Expect::default()
        )
        .is_err());
        assert!(set(dir.path(), "p", "demo-1", "", "Cy", &ppl, Expect::default()).is_err());
        assert_eq!(
            list(dir.path(), "p")
                .unwrap()
                .get("demo-1")
                .map(Entry::name),
            Some("Ana")
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join(LOG))
                .unwrap()
                .lines()
                .count(),
            1
        );
    }

    #[test]
    fn projects_keep_their_own_and_a_bad_bead_id_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let ppl = people_here();
        set(
            dir.path(),
            "p",
            "demo-1",
            "Ana",
            "DROdio",
            &ppl,
            Expect::default(),
        )
        .unwrap();
        assert!(list(dir.path(), "q").unwrap().is_empty());
        assert!(set(
            dir.path(),
            "p",
            "--all",
            "Ana",
            "DROdio",
            &ppl,
            Expect::default()
        )
        .is_err());
    }

    #[test]
    fn a_project_is_the_hosts_until_someone_is_named_and_the_change_is_logged() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let choices = people_here();
        let now = || project_accountable(&saved(dir, "P").unwrap(), "DROdio", &choices);
        assert_eq!(
            now(),
            ProjectAccountable {
                name: "DROdio".into(),
                id: None,
                chosen: false
            }
        );
        let v = project_version(dir, "P").unwrap();
        set_project(
            dir,
            "P",
            "Ana",
            Some("ana"),
            "DROdio",
            None,
            "DROdio",
            &choices,
            v,
        )
        .unwrap();
        assert_eq!(
            now(),
            ProjectAccountable {
                name: "Ana".into(),
                id: Some("ana".into()),
                chosen: true
            }
        );
        // Kept beside the tasks' picks, it is no task's.
        let task: Bead = serde_json::from_value(serde_json::json!({"id": "t"})).unwrap();
        let by_id = HashMap::from([("t", &task)]);
        let none = MemberNames::new();
        let (d, _) = default_for(
            &task,
            &by_id,
            &list(dir, "P").unwrap(),
            "DROdio",
            &[],
            &none,
            |_| None,
        );
        assert_eq!(d.name, "DROdio");
        let log = history(dir, "P", PROJECT).unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(
            (log[0].by.as_str(), log[0].after.as_deref()),
            ("DROdio", Some("Ana"))
        );
        assert_eq!(log[0].after_id.as_deref(), Some("ana"));
        // Back to the host is back to the default.
        set_project(
            dir, "P", "DROdio", None, "DROdio", None, "DROdio", &choices, 1,
        )
        .unwrap();
        assert!(!now().chosen);
        assert_eq!(project_version(dir, "P").unwrap(), 2);
    }

    #[test]
    fn a_task_with_no_other_default_falls_back_to_the_projects_accountable_person() {
        let tasks: Vec<Bead> = serde_json::from_value(serde_json::json!([
            {"id": "t", "created_by": "fern"},
            {"id": "e", "issue_type": "epic", "created_by": "fern"},
            {"id": "in-e", "parent": "e", "created_by": "Ben"},
        ]))
        .unwrap();
        let by_id: HashMap<&str, &Bead> = tasks.iter().map(|b| (b.id.as_str(), b)).collect();
        let none = MemberNames::new();
        let ana = Member {
            id: "a1".into(),
            ..member("Ana", RoomRole::Owner, true)
        };
        let ben = member("Ben", RoomRole::Collaborator, true);
        let project = |pick: Entry| BTreeMap::from([(PROJECT.to_string(), pick)]);
        let by_id_pick = || Entry::Person {
            id: "a1".into(),
            name: "Ana".into(),
        };
        let default = |chosen: &BTreeMap<String, Entry>, members: &[Member], id: &str| {
            let d = default_for(by_id[id], &by_id, chosen, "Dan", members, &none, |_| None).0;
            (d.name, d.from)
        };
        let members = [ana.clone(), ben.clone()];
        let picked = project(by_id_pick());
        assert_eq!(
            default(&picked, &members, "t"),
            ("Ana".into(), Source::Project)
        );
        let told = person_for(by_id["t"], &by_id, &picked, "Dan", &members, &none, |_| {
            None
        });
        assert_eq!(told.map(|m| m.id.as_str()), Some("a1"));
        // An epic that only has the project's default leaves its task to its own creator.
        assert_eq!(
            default(&picked, &members, "in-e"),
            ("Ben".into(), Source::Creator)
        );
        // No pick, the host picked by name, or a pick who is a Viewer now: the host, as before.
        let viewer = [
            Member {
                role: RoomRole::Viewer,
                ..ana
            },
            ben,
        ];
        for (chosen, members) in [
            (BTreeMap::new(), &members),
            (project("Dan".into()), &members),
            (picked.clone(), &viewer),
        ] {
            assert_eq!(default(&chosen, members, "t"), ("Dan".into(), Source::Host));
            let told = person_for(by_id["t"], &by_id, &chosen, "Dan", members, &none, |_| None);
            assert!(told.is_none());
        }
    }

    #[test]
    fn the_hosts_window_reads_a_project_pick_back_after_the_change() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let members = [member("Ana", RoomRole::Owner, true)];
        let view = || project_view(dir, "P", "DROdio", &members).unwrap();
        assert_eq!(
            (view().now.name, view().now.chosen, view().version),
            ("DROdio".into(), false, 0)
        );
        let choices = choices("DROdio", &members);
        set_project(
            dir,
            "P",
            "Ana",
            Some("ana"),
            "DROdio",
            None,
            "DROdio",
            &choices,
            0,
        )
        .unwrap();
        let after = view();
        assert_eq!(after.now.id.as_deref(), Some("ana"));
        assert!(after.now.chosen);
        assert_eq!(after.version, 1);
    }

    #[test]
    fn a_changes_answer_carries_its_own_count_so_undo_never_lands_over_a_later_change() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let choices = people_here();
        let change = |name, id, v| {
            let c = set_project(dir, "P", name, id, "DROdio", None, "DROdio", &choices, v)?;
            Ok::<_, BridgeError>(project_change(c, "DROdio", choices.clone()))
        };
        let to_ana = change("Ana", Some("ana"), 0).unwrap();
        assert_eq!(to_ana.view.version, project_version(dir, "P").unwrap());
        assert_eq!(
            (to_ana.view.now.name.as_str(), to_ana.before.name.as_str()),
            ("Ana", "DROdio")
        );
        assert!(!to_ana.before.chosen);
        // Picking who it already is changes nothing, the count included.
        let same = change("Ana", Some("ana"), 1).unwrap();
        assert_eq!(
            (same.view.version, same.before.clone()),
            (1, same.view.now.clone())
        );
        // Someone else changes it; the earlier window's Undo, with its count, is refused.
        change("Ben", Some("ben"), 1).unwrap();
        let undo = change("DROdio", None, to_ana.view.version).unwrap_err();
        assert!(undo.to_string().contains(CHANGED_SINCE), "{undo}");
        let shown = project_view(
            dir,
            "P",
            "DROdio",
            &[member("Ben", RoomRole::Collaborator, true)],
        );
        assert_eq!(shown.unwrap().now.name, "Ben");
    }

    #[test]
    fn only_the_host_or_whoever_is_accountable_changes_a_project_and_only_from_what_they_saw() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        // A second Ana, who isn't the one picked.
        let mut members = vec![
            member("Ana", RoomRole::Owner, true),
            member("Ben", RoomRole::Collaborator, true),
            member("Cy", RoomRole::Viewer, true),
            member("Dee", RoomRole::Owner, false),
        ];
        members.push(Member {
            id: "ana2".into(),
            ..member("Ana", RoomRole::Collaborator, true)
        });
        let choices = choices("DROdio", &members);
        let set = |name, id, by, by_id, v| {
            set_project(dir, "P", name, id, by, by_id, "DROdio", &choices, v)
        };
        assert!(set("Ana", Some("ana"), "Ben", Some("ben"), 0).is_err());
        // The host's name with a member's id is that member, not the host.
        assert!(set("Ana", Some("ana"), "DROdio", Some("ben"), 0).is_err());
        assert!(set("Ana", Some("ana"), "DROdio", None, 0).is_ok());
        // Ana answers for it now, so she may hand it on; Ben, and the other Ana, may not.
        assert!(set("Ben", Some("ben"), "Ben", Some("ben"), 1).is_err());
        assert!(set("Ben", Some("ben"), "Ana", Some("ana2"), 1).is_err());
        let stale = set("Ben", Some("ben"), "Ana", Some("ana"), 0).unwrap_err();
        assert!(stale.to_string().contains(CHANGED_SINCE), "{stale}");
        assert!(set("Ben", Some("ben"), "Ana", Some("ana"), 1).is_ok());
        // A Viewer, someone not yet admitted, or a stranger can't be named.
        for (name, id) in [("Cy", "cy"), ("Dee", "dee"), ("Zed", "zed")] {
            assert!(set(name, Some(id), "DROdio", None, 2).is_err(), "{name}");
        }
        assert_eq!(project_version(dir, "P").unwrap(), 2);
    }

    #[test]
    fn a_project_pick_who_can_no_longer_be_accountable_shows_the_host_and_follows_a_rename() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        set_project(
            dir,
            "P",
            "Ben",
            Some("ben"),
            "DROdio",
            None,
            "DROdio",
            &people_here(),
            0,
        )
        .unwrap();
        let viewer = choices(
            "DROdio",
            &[
                member("Ana", RoomRole::Owner, true),
                member("Ben", RoomRole::Viewer, true),
            ],
        );
        let shown = project_accountable(&saved(dir, "P").unwrap(), "DROdio", &viewer);
        assert_eq!((shown.name.as_str(), shown.chosen), ("DROdio", false));
        renamed(dir, "P", "ben", "Ben", "Benji", &[]).unwrap();
        let back = choices(
            "DROdio",
            &[Member {
                id: "ben".into(),
                ..member("Benji", RoomRole::Collaborator, true)
            }],
        );
        let shown = project_accountable(&saved(dir, "P").unwrap(), "DROdio", &back);
        assert_eq!((shown.name.as_str(), shown.chosen), ("Benji", true));
    }
}
