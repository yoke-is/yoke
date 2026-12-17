//! Each project's audit log: one line per thing that happened in it, in
//! `audit/<project>.jsonl` in Yoke's own folder. Every event the project's
//! thread records is entered here as it is written (`Threads::append`), chat
//! messages and agent replies included, and the approval gate enters each
//! request, approval, denial and automatic approval with `record`.
//!
//! An entry says who acted, which agent and whose agent it is, who is
//! Accountable for the project, who asked, the approval in force, the kind of
//! login the agent ran on when that is known, a link to what it is about, and
//! hashes of what went in and came out, never the words themselves.
//!
//! The file is only ever appended to. Each line carries the SHA-256 of the
//! line before it, so a line changed or taken out after the fact breaks the
//! chain, and `read` says where.

use crate::chat::{Author, Event, Role};
use crate::owners;
use crate::store::{read_json, Config};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Appends from different threads of the app must not interleave or chain off the same line.
static WRITE: Mutex<()> = Mutex::new(());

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
    /// "person" or "agent".
    pub kind: String,
    /// A person's room member id, when they are in the project's room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl Actor {
    pub fn person(a: &Author) -> Actor {
        Actor {
            name: a.name.clone(),
            kind: if a.role == Role::Agent {
                "agent"
            } else {
                "person"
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
}

/// What a caller knows about one thing that happened; `record` adds the rest.
#[derive(Debug, Clone, PartialEq)]
pub struct Fact {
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
    /// The person Accountable for the project: its host.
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

fn path(app_dir: &Path, project: &str) -> PathBuf {
    app_dir.join("audit").join(format!("{project}.jsonl"))
}

/// The last whole line of `f`, without its newline; empty for an empty file.
fn last_line(f: &mut fs::File) -> io::Result<String> {
    let len = f.metadata()?.len();
    let mut back = 4096u64;
    loop {
        let start = len.saturating_sub(back);
        f.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        let text = String::from_utf8_lossy(&buf);
        let trimmed = text.trim_end_matches('\n');
        if let Some(i) = trimmed.rfind('\n') {
            return Ok(trimmed[i + 1..].to_string());
        }
        if start == 0 {
            return Ok(trimmed.to_string());
        }
        back *= 4;
    }
}

/// The host's name, from `config.json`: Accountable for every project they host.
fn host_name(app_dir: &Path) -> Option<String> {
    let c: Config = read_json(&app_dir.join("config.json")).ok().flatten()?;
    let name = c.user_name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

fn owner_of(app_dir: &Path, project: &str, agent: &str) -> Option<owners::Who> {
    let o: owners::Owners = read_json(&app_dir.join("owners.json")).ok().flatten()?;
    o.projects.get(project)?.get(agent).map(|o| o.who.clone())
}

/// Enter `facts` in `project`'s log, in order.
pub fn record(app_dir: &Path, project: &str, facts: &[Fact]) -> io::Result<()> {
    if facts.is_empty() {
        return Ok(());
    }
    let accountable = host_name(app_dir);
    let _w = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let file = path(app_dir, project);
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
        hash(&last)
    };
    let mut buf = String::new();
    for fact in facts {
        let e = Entry {
            id: ulid::Ulid::new().to_string(),
            at: fact.at,
            project: project.into(),
            workspace: fact.workspace.clone(),
            kind: fact.kind.clone(),
            action: fact.action.clone(),
            actor: fact.actor.clone(),
            agent_owner: fact
                .agent
                .as_deref()
                .and_then(|a| owner_of(app_dir, project, a)),
            agent: fact.agent.clone(),
            accountable: accountable.clone(),
            requester: fact.requester.clone(),
            approval: fact.approval.clone(),
            credential: fact.credential,
            link: fact.link.clone(),
            input: fact.input.clone(),
            output: fact.output.clone(),
            retention: RETENTION.into(),
            prev,
        };
        let line = serde_json::to_string(&e).map_err(io::Error::other)?;
        prev = hash(&line);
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

/// `project`'s log, oldest first, and where its chain first breaks.
pub fn read(app_dir: &Path, project: &str) -> io::Result<Log> {
    let text = match fs::read_to_string(path(app_dir, project)) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let mut entries = Vec::new();
    let mut broken_at = None;
    let mut prev = String::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        match serde_json::from_str::<Entry>(line) {
            Ok(e) => {
                if broken_at.is_none() && e.prev != prev {
                    broken_at = Some(entries.len());
                }
                entries.push(e);
            }
            // A line that isn't an entry was changed or cut short: the chain breaks here.
            Err(_) => {
                broken_at.get_or_insert(entries.len());
            }
        }
        prev = hash(line);
    }
    Ok(Log { entries, broken_at })
}

fn agent_of(cook: &Option<String>) -> String {
    cook.clone().unwrap_or_else(|| "Concierge".into())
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
            let agent = agent_of(cook);
            let mut f = Fact::new(
                *at,
                "message",
                format!("{} asked {agent} in {to}", author.name),
                Actor::person(author),
            );
            f.agent = Some(agent);
            f.requester = Some(author.name.clone());
            // The host asks their own agents; a request from anyone else goes through the gate,
            // which enters its own approval.
            f.approval = (author.role == Role::Host).then_some(Approval::NotRequired);
            f.link = Some(format!("message:{id}"));
            f.input = Some(hash(&format!("{}{text}", context.as_deref().unwrap_or(""))));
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
                Actor::agent(&from.name),
            );
            f.agent = Some(from.name.clone());
            f.requester = Some(from.name.clone());
            f.link = Some(format!("agent:{id}"));
            f.output = Some(hash(text));
            f
        }
        Event::Posted { id, at, text, .. } => {
            let mut f = Fact::new(
                *at,
                "post",
                "Concierge posted unasked".into(),
                Actor::agent("Concierge"),
            );
            f.agent = Some("Concierge".into());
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
                    Actor::person(author),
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
            cook,
            author,
            ..
        } => {
            let mut f = Fact::new(
                *at,
                "steer",
                format!("{} steered {cook}", author.name),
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
            cook,
            author,
            ..
        } => {
            let mut f = Fact::new(
                *at,
                "interrupt",
                format!("{} interrupted {cook}", author.name),
                Actor::person(author),
            );
            f.agent = Some(cook.clone());
            f.requester = Some(author.name.clone());
            f.link = Some(format!("message:{id}"));
            f
        }
        Event::Cancelled { id, at } => {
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
        };
        record(d.path(), "p", &[from_event(&message)]).unwrap();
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
        let raw = fs::read_to_string(path(d.path(), "p")).unwrap();
        assert!(!raw.contains("Ship it") && !raw.contains("Draft the launch post"));
    }

    #[test]
    fn says_where_a_line_was_changed_or_taken_out() {
        let d = dir();
        let facts: Vec<_> = (0..4)
            .map(|i| Fact::new(i, "message", format!("m{i}"), Actor::agent("a")))
            .collect();
        record(d.path(), "p", &facts).unwrap();
        assert_eq!(read(d.path(), "p").unwrap().broken_at, None);
        let file = path(d.path(), "p");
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
        let file = path(d.path(), "p");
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
        };
        let f = from_event(&e);
        assert_eq!((f.agent.as_deref(), f.approval), (Some("Concierge"), None));
        assert_eq!(f.requester.as_deref(), Some("Megan"));
    }
}
