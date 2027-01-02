//! Each project's audit log: one line per thing that happened in it, in
//! `audit/<project>.jsonl` in Yoke's own folder. Every event the project's
//! thread records is entered here as it is written (`Threads::append`), chat
//! messages and agent replies included, and the approval gate enters each
//! request, approval, denial and automatic approval with `record`. A task the host changes on the
//! Board is entered with `host_changed_task`.
//!
//! An entry says who acted, which agent and whose agent it is, who is
//! Accountable for the project, who asked, the approval in force, the kind of
//! login the agent ran on when that is known, a link to what it is about, and
//! hashes of what went in and came out, never the words themselves.
//!
//! The file is only ever appended to. Each line carries the SHA-256 of the
//! line before it, so a line changed or taken out after the fact breaks the
//! chain at the line after it, and `read` says where. The chain has no anchor
//! outside the file: cutting off the latest lines, or writing every hash again
//! from a change onward, doesn't show.
//!
//! The hashes are plain SHA-256, so a short or common message ("yes") can be
//! found from its hash by guessing; they keep the words out of the file, not
//! out of reach of someone who can guess them.
//!
//! A project's log stays when the project is removed: it is the record of what
//! happened in it.

use crate::accountable;
use crate::auth;
use crate::chat::{Author, Delivered, Event, Role, Threads};
use crate::owners;
use crate::room::{self, Member};
use crate::store::{read_json, Config};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Appends from different threads of the app must not interleave or chain off the same line.
static WRITE: Mutex<()> = Mutex::new(());

/// What the id of a message the Concierge itself hands to a Plow agent starts with.
pub(crate) const PLOW_HANDOFF: &str = "plow-outbox-";

/// The kind of an entry for a task the host changed on the Board.
pub(crate) const TASK: &str = "task";

/// What the project keeps entries for. Nothing deletes them yet.
pub const RETENTION: &str = "keep";

/// The approval in force when something ran or was asked for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum Approval {
    /// The person asked their own agents, or no agent was asked: nothing to approve.
    NotRequired,
    /// The agent's owner has YOLO on: others' requests run without asking.
    Yolo { by: String },
    /// An automatic approval the owner set for this case.
    Rule { by: String, rule: String },
    /// A person pressed Approve.
    ApprovedBy { name: String },
    /// A person pressed Deny.
    DeniedBy { name: String },
    /// The request was dropped unanswered: `name` removed its sender, or the sender stopped waiting.
    WithdrawnBy { name: String },
    /// Waiting for the owner's Approve or Deny.
    Pending,
}

/// The kind of login an agent's work ran on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Credential {
    /// A person's own Claude or Codex plan.
    Subscription,
    ApiKey,
    Seat,
    /// Yoke wasn't told which.
    Unknown,
}

/// Who did something: a person, or an agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Actor {
    pub name: String,
    /// "person", "agent", or "yoke" for Yoke's own notices.
    pub kind: String,
    /// A person's room member id, when they are in the project's room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl Actor {
    pub fn person(a: &Author) -> Actor {
        Actor {
            name: a.name.clone(),
            kind: match a.role {
                Role::Agent => "agent",
                Role::Notice => "yoke",
                _ => "person",
            }
            .into(),
            id: (!a.id.is_empty()).then(|| a.id.clone()),
        }
    }

    pub fn agent(name: &str) -> Actor {
        Actor {
            name: name.into(),
            kind: "agent".into(),
            id: None,
        }
    }

    /// The person whose Mac this is, as their own projects name them.
    pub(crate) fn host(app_dir: &Path) -> Actor {
        Actor {
            name: host_name(app_dir).unwrap_or_else(|| "The owner".into()),
            kind: "person".into(),
            id: None,
        }
    }
}

/// What a caller knows about one thing that happened; `record` adds the rest.
#[derive(Debug, Clone, PartialEq)]
pub struct Fact {
    /// When it happened, in milliseconds since 1970.
    pub at: u64,
    /// A short word for what happened: message, reply, request, approval, denial, ...
    pub kind: String,
    /// What happened, in a few words, without the content.
    pub action: String,
    pub actor: Actor,
    /// The agent that acted or was asked.
    pub agent: Option<String>,
    pub requester: Option<String>,
    pub approval: Option<Approval>,
    pub credential: Credential,
    pub workspace: Option<String>,
    /// What it is about, such as `message:<id>`.
    pub link: Option<String>,
    pub input: Option<String>,
    pub output: Option<String>,
}

impl Fact {
    pub fn new(at: u64, kind: &str, action: String, actor: Actor) -> Fact {
        Fact {
            at,
            kind: kind.into(),
            action,
            actor,
            agent: None,
            requester: None,
            approval: None,
            credential: Credential::Unknown,
            workspace: None,
            link: None,
            input: None,
            output: None,
        }
    }

    /// Something `by` did just now on this Mac.
    pub(crate) fn now(kind: &str, action: String, by: Actor) -> Fact {
        Fact::new(crate::chat::now_ms(), kind, action, by)
    }
}

/// One line of the log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub at: u64,
    pub project: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    pub kind: String,
    pub action: String,
    pub actor: Actor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// The person the agent belongs to, as Yoke recorded its owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_owner: Option<owners::Who>,
    /// The person Accountable for the project when this was entered. None when that couldn't be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accountable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<Approval>,
    pub credential: Credential,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// `sha256:<hex>` of what went in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    /// `sha256:<hex>` of what came out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    pub retention: String,
    /// `sha256:<hex>` of the line before this one; empty on the first.
    pub prev: String,
}

/// A project's log as read, with where its chain first breaks, if it does.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Log {
    pub entries: Vec<Entry>,
    /// The position (from 0) of the first entry that doesn't follow on from the line before it:
    /// a line was changed or taken out, or a crash cut one short.
    pub broken_at: Option<usize>,
}

/// `sha256:<hex>` of `text`.
pub fn hash(text: &str) -> String {
    format!("sha256:{:x}", Sha256::digest(text.as_bytes()))
}

/// The log's file. A project id is letters and digits only, as a thread's is, so no id can
/// name a file outside `audit/`.
pub(crate) fn path(app_dir: &Path, project: &str) -> io::Result<PathBuf> {
    if project.is_empty() || !project.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("bad project id: {project:?}"),
        ));
    }
    Ok(app_dir.join("audit").join(format!("{project}.jsonl")))
}

/// `sha256:<hex>` of a line's bytes as they are in the file, valid UTF-8 or not.
fn hash_line(line: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(line))
}

/// The bytes of the last line of `f`, without its newline; empty for an empty file.
fn last_line(f: &mut fs::File) -> io::Result<Vec<u8>> {
    let len = f.metadata()?.len();
    let mut back = 4096u64;
    loop {
        let start = len.saturating_sub(back);
        f.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        let end = buf.iter().rposition(|&b| b != b'\n').map_or(0, |i| i + 1);
        let trimmed = &buf[..end];
        if let Some(i) = trimmed.iter().rposition(|&b| b == b'\n') {
            return Ok(trimmed[i + 1..].to_vec());
        }
        if start == 0 {
            return Ok(trimmed.to_vec());
        }
        back *= 4;
    }
}

/// The host's name, from `config.json`: Accountable for a project they picked no one else for.
pub(crate) fn host_name(app_dir: &Path) -> Option<String> {
    let c: Config = read_json(&app_dir.join("config.json")).ok().flatten()?;
    let name = c.user_name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// Who is Accountable for `project` now, as its details show: whom the host picked, while that
/// person may be, or else the host. `members` are its room's, read from the saved room when None.
/// A pick or a room that can't be read names no one, rather than someone it may not be.
fn accountable_for(app_dir: &Path, project: &str, members: Option<&[Member]>) -> Option<String> {
    let host = host_name(app_dir);
    let picks = accountable::saved(app_dir, project).ok()?;
    if !picks.contains_key(accountable::PROJECT) {
        return host;
    }
    let saved;
    let members = match members {
        Some(m) => m,
        None => {
            saved = room::saved_members(app_dir, project).ok()?;
            &saved
        }
    };
    let host = host.unwrap_or_default();
    let choices = accountable::choices(&host, members);
    let name = accountable::project_accountable(&picks, &host, &choices).name;
    (!name.is_empty()).then_some(name)
}

fn load_owners(app_dir: &Path) -> Option<owners::Owners> {
    read_json(&app_dir.join("owners.json")).ok().flatten()
}

fn owner_of(o: Option<&owners::Owners>, project: &str, agent: &str) -> Option<owners::Who> {
    o?.projects.get(project)?.get(agent).map(|o| o.who.clone())
}

/// Whether the host's agent `owner` is the host's own. Only the host's own messages, and ones no
/// agent was given (so with no owner), are marked `NotRequired`, so the question is whether the host is its owner: no owner recorded, or this
/// Mac's account (no user id: Yoke records an owner only as `owners::current`, the person on
/// this Mac), or the user id signed in here, `me`. A sign-in Yoke can't name counts as someone
/// else, so the entry claims nothing.
fn hosts_own(owner: Option<&owners::Who>, me: Option<&auth::LocalUser>) -> bool {
    match owner.and_then(|o| o.user_id.as_deref()) {
        None => true,
        Some(id) => me.is_some_and(|me| *me == auth::LocalUser::Known(id.to_string())),
    }
}

/// Enter `facts` in `project`'s log, in order.
pub fn record(app_dir: &Path, project: &str, facts: &[Fact]) -> io::Result<()> {
    record_as(app_dir, project, facts, None, &auth::local_user)
}

/// `record` for the project's open room, whose `members` can be newer than the saved room's.
pub(crate) fn record_in_room(
    app_dir: &Path,
    project: &str,
    facts: &[Fact],
    members: &[Member],
) -> io::Result<()> {
    record_as(app_dir, project, facts, Some(members), &auth::local_user)
}

/// `record`, with the open room's `members`, if it is one's, and `me` saying who is signed in on
/// this Mac.
fn record_as(
    app_dir: &Path,
    project: &str,
    facts: &[Fact],
    members: Option<&[Member]>,
    me: &dyn Fn() -> auth::LocalUser,
) -> io::Result<()> {
    if facts.is_empty() {
        return Ok(());
    }
    let file = path(app_dir, project)?;
    let accountable = accountable_for(app_dir, project, members);
    let owners = load_owners(app_dir);
    let agent_owners: Vec<_> = facts
        .iter()
        .map(|f| {
            f.agent
                .as_deref()
                .and_then(|a| owner_of(owners.as_ref(), project, a))
        })
        .collect();
    // Who is signed in, asked once and only when an entry turns on it, before the lock.
    let me = facts
        .iter()
        .zip(&agent_owners)
        .any(|(f, o)| {
            f.approval == Some(Approval::NotRequired)
                && o.as_ref().is_some_and(|o| o.user_id.is_some())
        })
        .then(me);
    let _w = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(file.parent().expect("audit/ has a parent"))?;
    let mut f = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(&file)?;
    let last = last_line(&mut f)?;
    let mut prev = if last.is_empty() {
        String::new()
    } else {
        hash_line(&last)
    };
    let mut buf = String::new();
    for (fact, agent_owner) in facts.iter().zip(agent_owners) {
        // The host asking an agent someone else owns needs that person's approval, which is
        // the approval gate's entry to make, not this one's.
        let approval = match &fact.approval {
            Some(Approval::NotRequired) if !hosts_own(agent_owner.as_ref(), me.as_ref()) => None,
            a => a.clone(),
        };
        let e = Entry {
            id: ulid::Ulid::new().to_string(),
            at: fact.at,
            project: project.into(),
            workspace: fact.workspace.clone(),
            kind: fact.kind.clone(),
            action: fact.action.clone(),
            actor: fact.actor.clone(),
            agent_owner,
            agent: fact.agent.clone(),
            accountable: accountable.clone(),
            requester: fact.requester.clone(),
            approval,
            credential: fact.credential,
            link: fact.link.clone(),
            input: fact.input.clone(),
            output: fact.output.clone(),
            retention: RETENTION.into(),
            prev,
        };
        let line = serde_json::to_string(&e).map_err(io::Error::other)?;
        prev = hash_line(line.as_bytes());
        buf.push_str(&line);
        buf.push('\n');
    }
    // A crash can leave a torn last line; the next entry starts on its own.
    if !last.is_empty() && f.metadata()?.len() > 0 {
        let mut end = [0u8];
        f.seek(SeekFrom::End(-1))?;
        f.read_exact(&mut end)?;
        if end[0] != b'\n' {
            buf.insert(0, '\n');
        }
    }
    f.write_all(buf.as_bytes())
}

/// Enter that the host changed `task` on the Board. The change is already made, so a failed write
/// is noted and doesn't fail it.
pub(crate) fn host_changed_task(app_dir: &Path, project: &str, task: &str, at: u64) {
    host_did_to_task(app_dir, project, task, "changed a task", at);
}

/// [`host_changed_task`], saying `what` the host did.
pub(crate) fn host_did_to_task(app_dir: &Path, project: &str, task: &str, what: &str, at: u64) {
    let host = Actor {
        name: host_name(app_dir).unwrap_or_else(|| "The Owner".into()),
        kind: "person".into(),
        id: None,
    };
    let mut f = Fact::new(at, TASK, format!("{} {what}", host.name), host);
    f.link = Some(format!("task:{task}"));
    if let Err(e) = record(app_dir, project, &[f]) {
        crate::applog::write(&format!("audit log for {project} not written: {e}"));
    }
}

/// Entries in a page of the log.
const PAGE: usize = 100;

/// Part of a project's log, oldest first.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Page {
    pub entries: Vec<Entry>,
    /// The position (from 0) of the first of `entries`: how many older ones there are, and what
    /// `page` takes as `before` for the next page back.
    pub from: usize,
    /// How many entries the whole log has.
    pub total: usize,
    /// As in `Log`, over the whole log.
    pub broken_at: Option<usize>,
    /// The entries before the page that are about the same things as those in it: a reply's
    /// says which project's agent answered.
    pub context: Vec<Entry>,
}

/// Hand each entry of `project`'s log to `each` with its position, oldest first, holding one line
/// at a time. Returns how many entries there are and where the chain first breaks.
fn scan(
    app_dir: &Path,
    project: &str,
    mut each: impl FnMut(usize, Entry),
) -> io::Result<(usize, Option<usize>)> {
    let file = path(app_dir, project)?;
    // Only the length is taken under the lock: what is there by then never changes, and an append
    // half written after it isn't read.
    let opened = {
        let _w = WRITE.lock().unwrap_or_else(|e| e.into_inner());
        fs::File::open(file).and_then(|f| f.metadata().map(|m| (f, m.len())))
    };
    let (f, len) = match opened {
        Ok(found) => found,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((0, None)),
        Err(e) => return Err(e),
    };
    let mut lines = BufReader::new(f.take(len));
    let (mut total, mut broken_at) = (0, None);
    let mut prev = String::new();
    let mut line = Vec::new();
    while {
        line.clear();
        lines.read_until(b'\n', &mut line)? > 0
    } {
        if line.ends_with(b"\n") {
            line.pop();
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        // A line that isn't UTF-8 (a crash cut a character in two) is no entry: a break.
        match std::str::from_utf8(&line)
            .ok()
            .and_then(|l| serde_json::from_str::<Entry>(l).ok())
        {
            Some(e) => {
                if broken_at.is_none() && e.prev != prev {
                    broken_at = Some(total);
                }
                each(total, e);
                total += 1;
            }
            // A line that isn't an entry was changed or cut short: the chain breaks here.
            None => {
                broken_at.get_or_insert(total);
            }
        }
        prev = hash_line(&line);
    }
    Ok((total, broken_at))
}

/// `project`'s log, oldest first, and where its chain first breaks.
pub fn read(app_dir: &Path, project: &str) -> io::Result<Log> {
    let mut entries = Vec::new();
    let (_, broken_at) = scan(app_dir, project, |_, e| entries.push(e))?;
    Ok(Log { entries, broken_at })
}

/// The last `PAGE` entries of `project`'s log, or the last before the position `before`.
pub fn page(app_dir: &Path, project: &str, before: Option<usize>) -> io::Result<Page> {
    let mut entries = VecDeque::new();
    let mut from = 0;
    let (total, broken_at) = scan(app_dir, project, |at, e| {
        if before.is_none_or(|b| at < b) {
            if entries.len() == PAGE {
                entries.pop_front();
                from += 1;
            }
            entries.push_back(e);
        }
    })?;
    let mut context = Vec::new();
    if from > 0 {
        let about: HashSet<_> = entries.iter().filter_map(|e| e.link.as_deref()).collect();
        scan(app_dir, project, |at, e| {
            if at < from && e.link.as_deref().is_some_and(|l| about.contains(l)) {
                context.push(e);
            }
        })?;
    }
    Ok(Page {
        entries: entries.into(),
        from,
        total,
        broken_at,
        context,
    })
}

/// The message an entry is about, as `words` found it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Words {
    /// Its words, with images by reference as the window's copy of a thread has them.
    Text {
        words: String,
        /// Only the host sees it, by the rule that keeps it from guests and the phone.
        host_only: bool,
    },
    /// The person deleted it before any agent replied.
    Deleted,
    /// The thread doesn't have it: it was never sent on, or its line is gone.
    Missing,
}

/// The words of the message `entry` of `project`'s log is about, from the project's thread. An
/// entry about what an agent wrote gets the text with the hash it kept, so one of several replies
/// to a message is never taken for another. Any other entry gets the person's message by its id.
pub fn words(app_dir: &Path, threads: &Threads, project: &str, entry: &str) -> io::Result<Words> {
    let mut found = None;
    scan(app_dir, project, |_, e| {
        if found.is_none() && e.id == entry {
            found = Some(e);
        }
    })?;
    let Some(entry) = found else {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "That entry isn't in the log any more.",
        ));
    };
    let link = entry.link.as_deref().unwrap_or("");
    let (kind, id) = link.split_once(':').unwrap_or_default();
    // A reaction names what it is on: `message|id`, `reply|id|file` or `posted|id`.
    let on: Vec<&str> = match kind {
        "reaction" => id
            .split_once(':')
            .map_or(Vec::new(), |(_, t)| t.split('|').collect()),
        _ => Vec::new(),
    };
    let id = on.get(1).copied().unwrap_or(id);
    if id.is_empty() {
        return Ok(Words::Missing);
    }
    let is_it = |e: &Event| match (on.as_slice(), e) {
        (["reply", _, f], Event::Reply { id: r, file, .. }) => r == id && file == f,
        (["posted", _], Event::Posted { id: p, .. }) => p == id,
        ([], e) if entry.output.is_some() => {
            let f = from_event(e);
            f.link == entry.link && f.output == entry.output
        }
        (["message", _] | [], Event::Sent { id: m, .. } | Event::Steered { id: m, .. }) => m == id,
        _ => false,
    };
    // The whole thread: a note about a message has its own id, so the lines naming that needn't hold it.
    let thread = threads.load(project)?;
    let private = crate::chat::private_ids(&thread);
    let mut found = Words::Missing;
    for (at, mut e) in threads.naming(project, id)? {
        if matches!(&e, Event::Cancelled { id: c, deleted: true, .. } if c == id) {
            return Ok(Words::Deleted);
        }
        if is_it(&e) {
            let host_only = crate::chat::host_only(&e, &private);
            crate::chat::refer_images(&mut e, project, at);
            if let Event::Sent { text, .. }
            | Event::Steered { text, .. }
            | Event::Reply { text, .. }
            | Event::Posted { text, .. }
            | Event::AgentChat { text, .. }
            | Event::Bot { text, .. } = e
            {
                found = Words::Text {
                    words: text,
                    host_only,
                };
            }
        }
    }
    Ok(found)
}

fn agent_of(cook: &Option<String>) -> String {
    cook.clone().unwrap_or_else(|| "Concierge".into())
}

/// The hash of a message's words. The context's length first, so no other split of the same
/// characters hashes alike.
fn input_of(context: Option<&str>, text: &str) -> String {
    let context = context.unwrap_or("");
    hash(&format!("{}:{context}{text}", context.len()))
}

/// What a thread event adds to its project's log.
pub fn from_event(e: &Event) -> Fact {
    match e {
        Event::Sent {
            id,
            at,
            text,
            cook,
            author,
            to,
            context,
            ..
        } => {
            if crate::chat::asked_no_agent(e) {
                let action = format!("{} wrote to people in {to}", author.name);
                let mut f = Fact::new(*at, "message", action, Actor::person(author));
                f.approval = Some(Approval::NotRequired);
                f.link = Some(format!("message:{id}"));
                f.input = Some(input_of(context.as_deref(), text));
                return f;
            }
            let agent = agent_of(cook);
            let notice = author.role == Role::Notice;
            let (kind, did) = if notice {
                ("notice", "told")
            } else {
                ("message", "asked")
            };
            let mut f = Fact::new(
                *at,
                kind,
                format!("{} {did} {agent} in {to}", author.name),
                Actor::person(author),
            );
            f.agent = Some(agent);
            // Yoke's notice is no one's request.
            f.requester = (!notice).then(|| author.name.clone());
            // The host asks their own agents; a request from anyone else goes through the gate,
            // which enters its own approval.
            f.approval = (author.role == Role::Host).then_some(Approval::NotRequired);
            f.link = Some(format!("message:{id}"));
            f.input = Some(input_of(context.as_deref(), text));
            f
        }
        Event::Reply {
            id,
            at,
            text,
            from,
            is_final,
            ..
        } => {
            let agent = agent_of(from);
            let word = if *is_final { "answered" } else { "replied to" };
            let mut f = Fact::new(
                *at,
                "reply",
                format!("{agent} {word} a message"),
                Actor::agent(&agent),
            );
            f.agent = Some(agent);
            f.link = Some(format!("message:{id}"));
            f.output = Some(hash(text));
            f
        }
        Event::AgentChat {
            id,
            at,
            from,
            to,
            text,
            reply_to,
            ..
        } => {
            let kind = if reply_to.is_some() {
                "agent_reply"
            } else {
                "agent_message"
            };
            let mut f = Fact::new(
                *at,
                kind,
                format!("{} wrote to {}", from.name, to.name),
                Actor {
                    kind: if from.person { "person" } else { "agent" }.into(),
                    ..Actor::agent(&from.name)
                },
            );
            f.agent = Some(from.name.clone());
            f.requester = Some(from.name.clone());
            f.link = Some(format!("agent:{id}"));
            f.output = Some(hash(text));
            f
        }
        Event::Posted {
            id,
            at,
            text,
            by_concierge,
            ..
        } => {
            let by = crate::chat::channel_post::author(*at, *by_concierge, text, "Concierge");
            let actor = by.map_or_else(
                || Actor {
                    name: "Yoke".into(),
                    kind: "yoke".into(),
                    id: None,
                },
                Actor::agent,
            );
            let mut f = Fact::new(*at, "post", format!("{} posted unasked", actor.name), actor);
            f.agent = by.map(Into::into);
            f.link = Some(format!("posted:{id}"));
            f.output = Some(hash(text));
            f
        }
        Event::Bot {
            id,
            at,
            alias,
            role,
            text,
            author,
            ..
        } => {
            let (actor, action) = if role == "me" {
                (
                    // The Concierge's own handoffs carry no role that says it is an agent.
                    if id.starts_with(PLOW_HANDOFF) {
                        Actor::agent(&author.name)
                    } else {
                        Actor::person(author)
                    },
                    format!("{} wrote to @{alias}", author.name),
                )
            } else {
                (
                    Actor::agent(alias),
                    format!(
                        "@{alias} {}",
                        if role == "bot" { "replied" } else { "status" }
                    ),
                )
            };
            let mut f = Fact::new(*at, "bot", action, actor);
            f.link = Some(format!("bot:{id}"));
            f.output = Some(hash(text));
            f
        }
        Event::Steered {
            id,
            at,
            text,
            to,
            cook,
            author,
            ..
        } => {
            let mut f = Fact::new(
                *at,
                "steer",
                format!("{} steered {cook} in {to}", author.name),
                Actor::person(author),
            );
            f.agent = Some(cook.clone());
            f.requester = Some(author.name.clone());
            f.approval = (author.role == Role::Host).then_some(Approval::NotRequired);
            f.link = Some(format!("message:{id}"));
            f.input = Some(hash(text));
            f
        }
        Event::Interrupted {
            id,
            at,
            to,
            cook,
            author,
            ..
        } => {
            let mut f = Fact::new(
                *at,
                "interrupt",
                format!("{} interrupted {cook} in {to}", author.name),
                Actor::person(author),
            );
            f.agent = Some(cook.clone());
            f.requester = Some(author.name.clone());
            f.link = Some(format!("message:{id}"));
            f
        }
        Event::Cancelled { id, at, .. } => {
            // The thread doesn't say who cancelled; only a person can.
            let who = Actor {
                name: String::new(),
                kind: "person".into(),
                id: None,
            };
            let mut f = Fact::new(*at, "cancel", "A message was cancelled".into(), who);
            f.link = Some(format!("message:{id}"));
            f
        }
        Event::Reaction {
            id,
            at,
            target,
            emoji,
            on,
            author,
        } => {
            let word = if *on {
                "reacted"
            } else {
                "took back a reaction"
            };
            let mut f = Fact::new(
                *at,
                "reaction",
                format!("{} {word} {emoji}", author.name),
                Actor::person(author),
            );
            f.link = Some(format!("reaction:{id}:{target}"));
            f
        }
        Event::AskedAgain {
            id,
            at,
            resent,
            ticket,
            retry,
            author,
        } => {
            let how = if *retry == Some(crate::chat::FROM_LIST) && ticket.is_none() {
                "may have sent a message again"
            } else if *resent {
                "sent a message again"
            } else {
                "reminded an agent of a message"
            };
            let mut f = Fact::new(
                *at,
                "ask-again",
                format!("{} {how}", author.name),
                Actor::person(author),
            );
            f.link = Some(format!("message:{id}"));
            f
        }
        Event::Delivery { id, at, state, .. } => {
            let how = match state {
                Delivered::Saved => "A message was saved, to go to its agent",
                Delivered::Sending => "A message was on its way to its agent",
                Delivered::Queued => "A message was queued for its agent",
                Delivered::Unconfirmed => "A message may not have reached its agent",
                Delivered::Refused => "A message couldn't be queued for its agent",
            };
            let yoke = Actor {
                name: "Yoke".into(),
                kind: "yoke".into(),
                id: None,
            };
            let mut f = Fact::new(*at, "delivery", how.into(), yoke);
            f.link = Some(format!("message:{id}"));
            f
        }
        Event::Model { id, at, model, .. } => {
            let yoke = Actor {
                name: "Yoke".into(),
                kind: "yoke".into(),
                id: None,
            };
            let mut f = Fact::new(
                *at,
                "model",
                format!("A reply was written by {model}"),
                yoke,
            );
            f.link = Some(format!("message:{id}"));
            f
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::write_json;

    fn dir() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        write_json(
            &d.path().join("config.json"),
            &Config {
                user_name: "DROdio".into(),
                ..Config::default()
            },
        )
        .unwrap();
        let mut o = owners::Owners::default();
        o.projects.entry("p".into()).or_default().insert(
            "dragon".into(),
            owners::Owner {
                who: owners::Who {
                    name: "DROdio".into(),
                    user_id: Some("user_dro".into()),
                },
                how: owners::How::Hired,
                since: 1,
            },
        );
        write_json(&d.path().join("owners.json"), &o).unwrap();
        d
    }

    /// The words the log's entries of `events` lead to, each as the window asks for them.
    fn words_of(events: &[Event], more: &[Fact]) -> Vec<Words> {
        let d = dir();
        let threads = Threads::new(d.path());
        threads.append("p", events).unwrap();
        record(d.path(), "p", more).unwrap();
        let log = read(d.path(), "p").unwrap();
        (log.entries.iter())
            .map(|e| words(d.path(), &threads, "p", &e.id).unwrap())
            .collect()
    }

    fn events(lines: &[serde_json::Value]) -> Vec<Event> {
        (lines.iter())
            .map(|v| serde_json::from_value(v.clone()).unwrap())
            .collect()
    }

    fn text(t: &str) -> Words {
        Words::Text {
            words: t.into(),
            host_only: false,
        }
    }

    #[test]
    fn a_message_and_what_is_about_it_say_whether_only_the_host_sees_them() {
        let dro = serde_json::json!({"id": "", "name": "DROdio", "role": "host"});
        let lines = |id: &str, words: &str| {
            events(&[
                serde_json::json!({"type": "sent", "id": id, "at": 1, "text": words, "to": "p", "label": "P", "author": dro}),
                serde_json::json!({"type": "reply", "id": id, "at": 2, "file": format!("{id}.md"), "seq": null, "is_final": true, "text": format!("Answer to {id}")}),
                serde_json::json!({"type": "reaction", "id": format!("r-{id}"), "at": 3, "target": format!("reply|{id}|{id}.md"), "emoji": "👍", "on": true, "author": dro}),
                serde_json::json!({"type": "agent_chat", "id": format!("c-{id}"), "at": 4, "from": {"name": "Yoke", "project": "p"}, "to": {"name": "you", "project": "p"}, "text": "It waits.", "reply_to": id}),
            ])
        };
        let marked = format!(
            "{} {{}} Private. -->\nBook it",
            crate::chat::IMESSAGE_MARK.trim_end()
        );
        let mut thread = lines("own", &marked);
        thread.extend(lines("open", "Ship it"));
        let only: Vec<_> = words_of(&thread, &[])
            .into_iter()
            .map(|w| match w {
                Words::Text { host_only, .. } => host_only,
                other => panic!("no words: {other:?}"),
            })
            .collect();
        assert_eq!(only, [true, true, true, true, false, false, false, false]);
        // The window reads these names.
        assert_eq!(
            serde_json::to_value(text("Hi")).unwrap(),
            serde_json::json!({"text": {"words": "Hi", "host_only": false}})
        );
    }

    #[test]
    fn an_entry_leads_to_the_words_of_its_own_message() {
        let dro = serde_json::json!({"id": "", "name": "DROdio", "role": "host"});
        let thread = events(&[
            serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": "Ship it", "to": "p", "label": "P", "author": dro}),
            serde_json::json!({"type": "reply", "id": "m1", "at": 2, "file": "m1.1.md", "seq": 1, "is_final": false, "text": "On it"}),
            serde_json::json!({"type": "reply", "id": "m1", "at": 3, "file": "m1.md", "seq": null, "is_final": true, "text": "Shipped"}),
            serde_json::json!({"type": "reaction", "id": "r1", "at": 4, "target": "reply|m1|m1.1.md", "emoji": "👍", "on": true, "author": dro}),
            serde_json::json!({"type": "agent_chat", "id": "c1", "at": 5, "from": {"name": "oak", "project": "p"}, "to": {"name": "elm", "project": "p"}, "text": "Review m1"}),
        ]);
        let mut approval = gated(
            6,
            "approval",
            "DROdio approved dragon",
            Actor::agent("dragon"),
            Approval::NotRequired,
        );
        approval.link = Some("message:m1".into());
        let mut held = approval.clone();
        held.link = Some("message:never-sent".into());
        assert_eq!(
            words_of(&thread, &[approval, held]),
            [
                text("Ship it"),
                text("On it"),
                text("Shipped"),
                text("On it"),
                text("Review m1"),
                text("Ship it"),
                Words::Missing,
            ]
        );
    }

    #[test]
    fn a_message_its_person_deleted_keeps_its_words_to_itself() {
        let thread = events(&[
            serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": "Oops", "to": "p", "label": "P"}),
            serde_json::json!({"type": "cancelled", "id": "m1", "at": 2, "deleted": true}),
            serde_json::json!({"type": "sent", "id": "m2", "at": 3, "text": "Kept", "to": "p", "label": "P"}),
            serde_json::json!({"type": "cancelled", "id": "m2", "at": 4}),
        ]);
        assert_eq!(
            words_of(&thread, &[]),
            [Words::Deleted, Words::Deleted, text("Kept"), text("Kept")]
        );
    }

    #[test]
    fn a_picture_in_a_message_is_named_as_the_window_fetches_it() {
        let png = "data:image/png;base64,iVBORw0KGgo=";
        let thread = events(&[
            serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": format!("Look\n![shot]({png})"), "to": "p", "label": "P"}),
        ]);
        let Words::Text { words: said, .. } = &words_of(&thread, &[])[0] else {
            panic!("no words")
        };
        assert!(
            said.contains("yoke-image:") && !said.contains("base64"),
            "{said}"
        );
    }

    #[test]
    fn a_steer_and_an_interruption_say_which_projects_agent_they_were_for() {
        let dro = serde_json::json!({"id": "", "name": "DROdio", "role": "host"});
        let said: Vec<_> = events(&[
            serde_json::json!({"type": "steered", "id": "s1", "at": 1, "text": "Faster", "to": "q", "label": "Q", "cook": "vale", "entered": true, "author": dro}),
            serde_json::json!({"type": "interrupted", "id": "i1", "at": 2, "to": "q", "label": "Q", "cook": "vale", "author": dro}),
        ])
        .iter()
        .map(|e| from_event(e).action)
        .collect();
        assert_eq!(
            said,
            ["DROdio steered vale in q", "DROdio interrupted vale in q"]
        );
    }

    fn dro_signed_in() -> auth::LocalUser {
        auth::LocalUser::Known("user_dro".into())
    }

    fn megan() -> Author {
        Author {
            id: "m-megan".into(),
            name: "Megan".into(),
            role: Role::Guest,
        }
    }

    /// The gate's entries, as the approval layer records them.
    fn gated(at: u64, kind: &str, action: &str, actor: Actor, approval: Approval) -> Fact {
        let mut f = Fact::new(at, kind, action.into(), actor);
        f.agent = Some("dragon".into());
        f.requester = Some("Megan".into());
        f.approval = Some(approval);
        f.credential = Credential::Subscription;
        f.workspace = Some("kitchen-1".into());
        f.link = Some("message:m2".into());
        f.input = Some(hash("Draft the launch post"));
        f
    }

    #[test]
    fn enters_a_chat_message_a_gated_request_its_approval_a_denial_and_a_yolo_approval() {
        let d = dir();
        let message = Event::Sent {
            id: "m1".into(),
            at: 10,
            text: "Ship it".into(),
            to: "p".into(),
            label: "Yoke".into(),
            cook: Some("dragon".into()),
            context: None,
            author: Author {
                name: "DROdio".into(),
                ..Author::default()
            },
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        record_as(d.path(), "p", &[from_event(&message)], None, &dro_signed_in).unwrap();
        let dro = Actor::person(&Author {
            name: "DROdio".into(),
            ..Author::default()
        });
        record(
            d.path(),
            "p",
            &[
                gated(
                    11,
                    "request",
                    "Megan asked dragon",
                    Actor::person(&megan()),
                    Approval::Pending,
                ),
                gated(
                    12,
                    "approval",
                    "DROdio approved dragon working on this for Megan",
                    dro.clone(),
                    Approval::ApprovedBy {
                        name: "DROdio".into(),
                    },
                ),
                gated(
                    13,
                    "denial",
                    "DROdio denied dragon working on this for Megan",
                    dro,
                    Approval::DeniedBy {
                        name: "DROdio".into(),
                    },
                ),
                gated(
                    14,
                    "approval",
                    "Approved automatically: dragon is on YOLO",
                    Actor::agent("dragon"),
                    Approval::Yolo {
                        by: "DROdio".into(),
                    },
                ),
            ],
        )
        .unwrap();

        let log = read(d.path(), "p").unwrap();
        assert_eq!(log.broken_at, None);
        let kinds: Vec<_> = log
            .entries
            .iter()
            .map(|e| (e.kind.as_str(), e.approval.clone()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("message", Some(Approval::NotRequired)),
                ("request", Some(Approval::Pending)),
                (
                    "approval",
                    Some(Approval::ApprovedBy {
                        name: "DROdio".into()
                    })
                ),
                (
                    "denial",
                    Some(Approval::DeniedBy {
                        name: "DROdio".into()
                    })
                ),
                (
                    "approval",
                    Some(Approval::Yolo {
                        by: "DROdio".into()
                    })
                ),
            ]
        );
        for e in &log.entries {
            assert_eq!(e.project, "p");
            assert_eq!(e.agent.as_deref(), Some("dragon"));
            assert_eq!(
                e.agent_owner.as_ref().map(|w| w.name.as_str()),
                Some("DROdio")
            );
            assert_eq!(e.accountable.as_deref(), Some("DROdio"));
            assert!(e.requester.is_some());
            assert!(e.link.as_deref().is_some_and(|l| l.starts_with("message:")));
            assert!(e.input.as_deref().is_some_and(|h| h.starts_with("sha256:")));
            assert_eq!(e.retention, "keep");
        }
        let request = &log.entries[1];
        assert_eq!(
            (request.actor.name.as_str(), request.actor.id.as_deref()),
            ("Megan", Some("m-megan"))
        );
        assert_eq!(request.credential, Credential::Subscription);
        assert_eq!(request.workspace.as_deref(), Some("kitchen-1"));
        // No words are kept, only their hash.
        let raw = fs::read_to_string(path(d.path(), "p").unwrap()).unwrap();
        assert!(!raw.contains("Ship it") && !raw.contains("Draft the launch post"));
    }

    /// The project's saved room, with Megan in it as `role`.
    fn save_room(app_dir: &Path, role: &str) {
        let megan = serde_json::json!({
            "id": "m-megan", "name": "Megan", "admitted": true, "role": role,
        });
        write_json(
            &crate::room::path(app_dir, "p"),
            &serde_json::json!({ "members": [megan] }),
        )
        .unwrap();
    }

    /// The host makes `member` Accountable for the project, as Project details does.
    fn pick(app_dir: &Path, member: &str) {
        let megan = crate::arci_lists::Entry::Person {
            id: "m-megan".into(),
            name: "Megan".into(),
        };
        let choices = [crate::arci_lists::Entry::Name("DROdio".into()), megan];
        let version = accountable::project_version(app_dir, "p").unwrap();
        accountable::set_project(
            app_dir,
            "p",
            "",
            Some(member),
            "DROdio",
            None,
            "DROdio",
            &choices,
            version,
        )
        .unwrap();
    }

    #[test]
    fn a_new_entry_names_the_projects_accountable_person_and_the_earlier_ones_stay() {
        let d = dir();
        let threads = Threads::new(d.path());
        let mut at = 0;
        let mut enter = || {
            at += 1;
            let sent = serde_json::json!({
                "type": "sent", "id": format!("m{at}"), "at": at, "text": "Ship it", "to": "p", "label": "Yoke",
            });
            threads.append("p", &events(&[sent])).unwrap();
            let log = read(d.path(), "p").unwrap();
            assert_eq!(log.broken_at, None);
            log.entries.last().unwrap().accountable.clone()
        };
        let raw = || fs::read_to_string(path(d.path(), "p").unwrap()).unwrap();
        save_room(d.path(), "collaborator");
        assert_eq!(enter().as_deref(), Some("DROdio"), "nobody picked");
        let before = raw();

        pick(d.path(), "m-megan");
        assert_eq!(enter().as_deref(), Some("Megan"));
        assert!(raw().starts_with(&before), "entries already written stay");

        // A Viewer can't be Accountable, so the host is again, as Project details shows.
        save_room(d.path(), "viewer");
        assert_eq!(enter().as_deref(), Some("DROdio"));
        // Nor can someone in a room that is gone.
        fs::remove_file(crate::room::path(d.path(), "p")).unwrap();
        assert_eq!(enter().as_deref(), Some("DROdio"));
    }

    #[test]
    fn an_entry_names_no_one_accountable_when_who_was_picked_cant_be_read() {
        let d = dir();
        save_room(d.path(), "owner");
        pick(d.path(), "m-megan");
        let fact = Fact::new(1, "post", "Posted".into(), Actor::agent("dragon"));
        let enter = || {
            record(d.path(), "p", std::slice::from_ref(&fact)).unwrap();
            let log = read(d.path(), "p").unwrap();
            log.entries.last().unwrap().accountable.clone()
        };
        assert_eq!(enter().as_deref(), Some("Megan"));
        fs::write(crate::room::path(d.path(), "p"), "{").unwrap();
        assert_eq!(enter(), None);
        save_room(d.path(), "owner");
        fs::write(d.path().join("accountable.json"), "{").unwrap();
        assert_eq!(enter(), None);
    }

    #[test]
    fn says_where_a_line_was_changed_or_taken_out() {
        let d = dir();
        let facts: Vec<_> = (0..4)
            .map(|i| Fact::new(i, "message", format!("m{i}"), Actor::agent("a")))
            .collect();
        record(d.path(), "p", &facts).unwrap();
        assert_eq!(read(d.path(), "p").unwrap().broken_at, None);
        let file = path(d.path(), "p").unwrap();
        let lines: Vec<String> = fs::read_to_string(&file)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();

        fs::write(
            &file,
            lines.join("\n").replace("\"m1\"", "\"edited\"") + "\n",
        )
        .unwrap();
        assert_eq!(read(d.path(), "p").unwrap().broken_at, Some(2));

        let without: Vec<_> = lines
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != 1)
            .map(|(_, l)| l.as_str())
            .collect();
        fs::write(&file, without.join("\n") + "\n").unwrap();
        assert_eq!(read(d.path(), "p").unwrap().broken_at, Some(1));
    }

    #[test]
    fn a_page_holds_the_newest_entries_and_the_next_one_back_those_before_it() {
        let d = dir();
        let none = page(d.path(), "p", None).unwrap();
        assert_eq!((none.entries.len(), none.from, none.total), (0, 0, 0));
        let facts: Vec<_> = (0..250)
            .map(|i| Fact::new(i, "message", format!("m{i}"), Actor::agent("a")))
            .collect();
        record(d.path(), "p", &facts).unwrap();
        let held = |p: &Page| {
            let at: Vec<_> = p.entries.iter().map(|e| e.at).collect();
            (at[0], at[at.len() - 1], at.len(), p.from, p.total)
        };
        let newest = page(d.path(), "p", None).unwrap();
        assert_eq!(held(&newest), (150, 249, 100, 150, 250));
        // An entry written meanwhile moves nothing.
        let later = Fact::new(250, "message", "m250".into(), Actor::agent("a"));
        record(d.path(), "p", &[later]).unwrap();
        let middle = page(d.path(), "p", Some(newest.from)).unwrap();
        assert_eq!(held(&middle), (50, 149, 100, 50, 251));
        let oldest = page(d.path(), "p", Some(middle.from)).unwrap();
        assert_eq!(held(&oldest), (0, 49, 50, 0, 251));
        assert_eq!(oldest.broken_at, None);
    }

    #[test]
    fn a_page_says_where_the_log_breaks_outside_it() {
        let d = dir();
        let facts: Vec<_> = (0..150)
            .map(|i| Fact::new(i, "message", format!("m{i}"), Actor::agent("a")))
            .collect();
        record(d.path(), "p", &facts).unwrap();
        let file = path(d.path(), "p").unwrap();
        let raw = fs::read_to_string(&file).unwrap();
        fs::write(&file, raw.replace("\"m7\"", "\"edited\"")).unwrap();
        let newest = page(d.path(), "p", None).unwrap();
        assert_eq!((newest.from, newest.broken_at), (50, Some(8)));
    }

    #[test]
    fn a_page_brings_the_older_entries_its_own_are_about() {
        let d = dir();
        let about = |at: u64, kind: &str, link: &str| {
            let mut f = Fact::new(at, kind, format!("{kind} {at}"), Actor::agent("a"));
            f.link = Some(link.into());
            f
        };
        let mut facts = vec![
            about(0, "message", "message:asked"),
            about(1, "message", "message:other"),
        ];
        facts.extend((2..101).map(|i| about(i, "agent_message", &format!("agent:{i}"))));
        facts.push(about(101, "reply", "message:asked"));
        record(d.path(), "p", &facts).unwrap();
        let newest = page(d.path(), "p", None).unwrap();
        assert_eq!((newest.entries.len(), newest.from), (100, 2));
        let context: Vec<_> = newest.context.iter().map(|e| e.action.as_str()).collect();
        assert_eq!(context, ["message 0"]);
    }

    #[test]
    fn chains_on_from_the_last_line_across_appends_and_a_torn_line() {
        let d = dir();
        record(
            d.path(),
            "p",
            &[Fact::new(1, "message", "one".into(), Actor::agent("a"))],
        )
        .unwrap();
        record(
            d.path(),
            "p",
            &[Fact::new(2, "message", "two".into(), Actor::agent("a"))],
        )
        .unwrap();
        assert_eq!(read(d.path(), "p").unwrap().broken_at, None);
        // A crash mid-write leaves a torn line: the next entry starts on its own line, and the
        // torn one is where the chain shows a break.
        let file = path(d.path(), "p").unwrap();
        let mut f = OpenOptions::new().append(true).open(&file).unwrap();
        f.write_all(b"{\"id\":\"torn").unwrap();
        record(
            d.path(),
            "p",
            &[Fact::new(3, "message", "three".into(), Actor::agent("a"))],
        )
        .unwrap();
        let log = read(d.path(), "p").unwrap();
        assert_eq!(
            log.entries.iter().map(|e| e.at).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert_eq!(log.broken_at, Some(2));
    }

    #[test]
    fn every_line_the_thread_records_is_entered_in_its_projects_log() {
        let d = dir();
        let line = Event::Bot {
            id: "b1".into(),
            at: 5,
            alias: "helper".into(),
            role: "me".into(),
            from: "DROdio".into(),
            text: "hello".into(),
            author: Author {
                name: "DROdio".into(),
                ..Author::default()
            },
        };
        crate::chat::Threads::new(d.path())
            .record("p", &line)
            .unwrap();
        let log = read(d.path(), "p").unwrap();
        assert_eq!(log.entries.len(), 1);
        let e = &log.entries[0];
        assert_eq!(
            (e.kind.as_str(), e.actor.name.as_str(), e.link.as_deref()),
            ("bot", "DROdio", Some("bot:b1"))
        );
        assert_eq!(e.output.as_deref(), Some(hash("hello").as_str()));
    }

    #[test]
    fn a_post_is_entered_as_the_agents_that_signed_it_and_a_note_as_yokes() {
        let now = crate::chat::now_ms();
        let post = |at: u64, by_concierge: bool, text: &str| {
            let e = serde_json::json!({"type": "posted", "id": "p", "at": at, "file": "p.md", "text": text, "by_concierge": by_concierge});
            let f = from_event(&serde_json::from_value(e).unwrap());
            (f.action, f.actor.name, f.actor.kind, f.agent)
        };
        let entry = |by: &str, kind: &str| {
            let agent = (kind == "agent").then(|| by.to_string());
            (
                format!("{by} posted unasked"),
                by.to_string(),
                kind.to_string(),
                agent,
            )
        };
        assert_eq!(
            post(now, true, "**birch:**\n\nMerged."),
            entry("birch", "agent")
        );
        assert_eq!(post(now, true, "Merged."), entry("Concierge", "agent"));
        assert_eq!(post(now, false, "Held: waiting."), entry("Yoke", "yoke"));
        // From before a post said whose it is.
        assert_eq!(post(1, false, "Merged."), entry("Concierge", "agent"));
    }

    #[test]
    fn a_message_the_waiting_list_sent_again_is_entered_as_sure_only_when_it_was() {
        let entered = |more: serde_json::Value| {
            let mut line = serde_json::json!({"type": "asked_again", "id": "m1", "at": 1, "resent": true,
                "author": {"name": "Yoke", "role": "notice"}});
            (line.as_object_mut().unwrap()).extend(more.as_object().unwrap().clone());
            from_event(&events(&[line])[0]).action
        };
        let sure = "Yoke sent a message again";
        assert_eq!(
            entered(serde_json::json!({"retry": 0, "ticket": "t2"})),
            sure
        );
        assert_eq!(entered(serde_json::json!({"retry": 1})), sure);
        let unsure = "Yoke may have sent a message again";
        assert_eq!(entered(serde_json::json!({"retry": 0})), unsure);
    }

    #[test]
    fn yokes_notice_to_an_agent_is_entered_as_yoke_telling_it_not_as_anyones_request() {
        let e = Event::Sent {
            id: "n".into(),
            at: 1,
            text: "@fern task-1 (Ship it) is done.".into(),
            to: "p".into(),
            label: "fern".into(),
            cook: Some("fern".into()),
            context: None,
            author: Author {
                role: Role::Notice,
                name: "Yoke".into(),
                ..Author::default()
            },
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: true,
        };
        let f = from_event(&e);
        assert_eq!(
            (f.kind.as_str(), f.action.as_str(), f.actor.kind.as_str()),
            ("notice", "Yoke told fern in p", "yoke")
        );
        assert_eq!((f.agent.as_deref(), f.requester), (Some("fern"), None));
    }

    #[test]
    fn a_guests_message_carries_no_approval_until_the_gate_enters_one() {
        let e = Event::Sent {
            id: "m".into(),
            at: 1,
            text: "hi".into(),
            to: "p".into(),
            label: "Yoke".into(),
            cook: None,
            context: None,
            author: megan(),
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        let f = from_event(&e);
        assert_eq!((f.agent.as_deref(), f.approval), (Some("Concierge"), None));
        assert_eq!(f.requester.as_deref(), Some("Megan"));
    }

    #[test]
    fn a_line_torn_inside_a_character_is_a_break_not_an_unreadable_log() {
        let d = dir();
        record(
            d.path(),
            "p",
            &[Fact::new(
                1,
                "message",
                "Zoë wrote".into(),
                Actor::agent("a"),
            )],
        )
        .unwrap();
        let file = path(d.path(), "p").unwrap();
        let mut f = OpenOptions::new().append(true).open(&file).unwrap();
        // The first byte of "ë" alone: what a crash mid-write can leave.
        f.write_all(b"{\"action\":\"Zo\xc3").unwrap();
        record(
            d.path(),
            "p",
            &[Fact::new(2, "message", "after".into(), Actor::agent("a"))],
        )
        .unwrap();
        let log = read(d.path(), "p").unwrap();
        assert_eq!(log.entries.iter().map(|e| e.at).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(log.broken_at, Some(1));
        // The entry after the torn line chains from it, byte for byte.
        let raw = fs::read(&file).unwrap();
        let torn = raw.split(|&b| b == b'\n').nth(1).unwrap();
        assert_eq!(log.entries[1].prev, hash_line(torn));
    }

    #[test]
    fn what_the_host_does_is_entered_under_their_name_and_todays_date() {
        let d = dir();
        let f = Fact::now("stop", "Stopped an agent".into(), Actor::host(d.path()));
        record(d.path(), "p", &[f]).unwrap();
        let e = read(d.path(), "p").unwrap().entries.remove(0);
        assert_eq!((e.actor.name.as_str(), e.kind.as_str()), ("DROdio", "stop"));
        // In milliseconds: in seconds, the window dates it January 1970.
        assert!(e.at > 1_700_000_000_000, "{}", e.at);
    }

    #[test]
    fn a_project_id_that_could_name_another_file_is_refused() {
        let d = dir();
        for bad in ["../config", "a/b", "", ".."] {
            let f = Fact::new(1, "message", "x".into(), Actor::agent("a"));
            assert_eq!(
                record(d.path(), bad, &[f]).unwrap_err().kind(),
                io::ErrorKind::InvalidInput,
                "{bad:?}"
            );
            assert_eq!(
                read(d.path(), bad).unwrap_err().kind(),
                io::ErrorKind::InvalidInput,
                "{bad:?}"
            );
        }
        assert!(!d.path().join("config.jsonl").exists());
        // The ids Yoke makes for projects are taken.
        let real = crate::store::new_id();
        let f = Fact::new(1, "message", "x".into(), Actor::agent("a"));
        record(d.path(), &real, &[f]).unwrap();
        assert_eq!(read(d.path(), &real).unwrap().entries.len(), 1);
    }

    #[test]
    fn the_host_asking_an_agent_someone_else_owns_is_left_for_the_gate() {
        let d = dir();
        let mut o: owners::Owners = read_json(&d.path().join("owners.json")).unwrap().unwrap();
        let mut hire = |agent: &str, name: &str, user_id: Option<&str>| {
            o.projects.entry("p".into()).or_default().insert(
                agent.into(),
                owners::Owner {
                    who: owners::Who {
                        name: name.into(),
                        user_id: user_id.map(String::from),
                    },
                    how: owners::How::Hired,
                    since: 1,
                },
            );
        };
        hire("otter", "Megan", Some("user_megan"));
        // Someone else who goes by the host's name: told apart by their account.
        hire("namesake", "DROdio", Some("user_other"));
        // Hired on this Mac with no sign-in: this Mac's account, the host's.
        hire("local", "Mac user", None);
        write_json(&d.path().join("owners.json"), &o).unwrap();
        let sent = |cook: &str| {
            from_event(&Event::Sent {
                id: "m".into(),
                at: 1,
                text: "hi".into(),
                to: "p".into(),
                label: "Yoke".into(),
                cook: Some(cook.into()),
                context: None,
                author: Author {
                    name: "DROdio".into(),
                    role: Role::Host,
                    ..Author::default()
                },
                ticket: None,
                group_id: None,
                unwatched: false,
            })
        };
        let facts: Vec<_> = ["dragon", "otter", "namesake", "local"].map(sent).to_vec();
        record_as(d.path(), "p", &facts, None, &dro_signed_in).unwrap();
        let mine = Some(Approval::NotRequired);
        let got = |log: Log| {
            log.entries
                .into_iter()
                .map(|e| e.approval)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            got(read(d.path(), "p").unwrap()),
            [mine.clone(), None, None, mine.clone()]
        );
        // A sign-in Yoke can't name yet counts as someone else: the entry claims nothing.
        fs::remove_file(path(d.path(), "p").unwrap()).unwrap();
        record_as(d.path(), "p", &facts, None, &|| auth::LocalUser::Unresolved).unwrap();
        assert_eq!(got(read(d.path(), "p").unwrap()), [None, None, None, mine]);
    }

    #[test]
    fn the_context_and_the_words_hash_apart_however_they_split() {
        let sent = |context: Option<&str>, text: &str| {
            from_event(&Event::Sent {
                id: "m".into(),
                at: 1,
                text: text.into(),
                to: "p".into(),
                label: "Yoke".into(),
                cook: None,
                context: context.map(String::from),
                author: megan(),
                ticket: None,
                group_id: None,
                unwatched: false,
            })
            .input
        };
        assert_ne!(sent(Some("ab"), "c"), sent(Some("a"), "bc"));
    }
}
