//! What an audit entry is about: the task, who is Accountable for it, and who first asked for it.
//! Each is what the project's own records say, or [`NOT_KNOWN`]: never a guess, so a record that
//! can't be read is never turned into the host.
//!
//! The task is the one changed on the Board, the one the message names (`task-ab12`, `epic-x2`), or
//! the one named by the message an entry answers. Who is Accountable is looked for in the Board's
//! order (`accountable.rs`), down to the project's own Accountable person and then its host, when
//! the entry is written. Who first asked is the person who wrote the first chat message the task's
//! description cites; for a message about no task, whoever wrote it.
//!
//! An invited person is told only by room id. The Board also goes by a name where that is all a
//! record has, which can mean someone else, so there the log says not known.
//!
//! The task list is the last one Yoke read. Nothing here runs `bd` or waits on another Mac: an
//! entry is written while the project's thread is locked.

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use regex::Regex;

use crate::accountable::{self, name_key, MemberNames};
use crate::arci_lists::Entry;
use crate::beads::Bead;
use crate::chat::{Author, Event, Role, Threads};
use crate::room::{Member, Room};

/// Written in place of a task or a person the records don't give. A person who goes by these words
/// has their room id beside them.
pub const NOT_KNOWN: &str = "Not known";

/// The words an entry is about, which may name a task, and who wrote them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Said {
    /// The id of the task itself, for a change made to it rather than words that name it.
    pub task: Option<String>,
    pub text: String,
    /// What they had selected, sent ahead of the text: it names the task when the text names none.
    pub context: String,
    /// The person who wrote it; none for an agent or for Yoke.
    pub by: Option<Author>,
    /// The project it went to, whose tasks it names; none for the log's own.
    pub to: Option<String>,
    /// What it answers, as an entry links to it: `message:<id>` or `agent:<id>`.
    pub answers: Option<String>,
    /// It reached an agent partway through work that these words don't have to name, so with no
    /// task named, that work's task and people aren't known.
    pub mid_work: bool,
    /// It happened in a project this person joined: this Mac's records don't say who is
    /// Accountable for that project.
    pub joined: bool,
}

/// Enter `fact`, an agent its actor started on this Mac's node, in `project`'s log. Only someone in
/// a project they joined has a room id here (`own_actor`); in one of this Mac's own, the entry's
/// actor says enough.
pub(crate) fn record_start(
    app_dir: &Path,
    project: &str,
    mut fact: crate::audit::Fact,
) -> io::Result<()> {
    fact.said = fact.actor.id.as_deref().map(|id| Said {
        by: Some(Author::guest(id, &fact.actor.name)),
        joined: true,
        ..Said::default()
    });
    crate::audit::record(app_dir, project, &[fact])
}

/// A person as an entry names them, with their room member id when they have one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
    pub name: String,
    pub id: Option<String>,
}

impl Named {
    fn unknown() -> Named {
        Named {
            name: NOT_KNOWN.into(),
            id: None,
        }
    }

    fn new(name: &str, id: Option<&str>) -> Named {
        if name.trim().is_empty() {
            return Named::unknown();
        }
        Named {
            name: name.trim().into(),
            id: id.filter(|id| !id.is_empty()).map(str::to_string),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Subject {
    /// As people write it: `task-ab12`, `epic-x2`.
    pub task: String,
    pub accountable: Named,
    pub first_asked: Named,
}

impl Subject {
    fn unknown() -> Subject {
        Subject {
            task: NOT_KNOWN.into(),
            accountable: Named::unknown(),
            first_asked: Named::unknown(),
        }
    }
}

type Tasks = Arc<dyn Fn(&str) -> Option<Vec<Bead>> + Send + Sync>;

/// Where each app folder's task lists come from.
static TASKS: LazyLock<Mutex<HashMap<PathBuf, Tasks>>> = LazyLock::new(Default::default);

/// Take the tasks of projects kept in `app_dir` from `tasks`, by project id. It must answer at
/// once, from what is already read; none when nothing is.
pub fn read_tasks_with(
    app_dir: &Path,
    tasks: impl Fn(&str) -> Option<Vec<Bead>> + Send + Sync + 'static,
) {
    let mut all = TASKS.lock().unwrap_or_else(|e| e.into_inner());
    all.insert(app_dir.to_path_buf(), Arc::new(tasks));
}

fn tasks_of(app_dir: &Path, project: &str) -> Option<Vec<Bead>> {
    let read = {
        let all = TASKS.lock().unwrap_or_else(|e| e.into_inner());
        all.get(app_dir).cloned()
    }?;
    read(project)
}

/// The words of `e`, when it has some of its own: anything else is about the message it links to.
pub fn said(e: &Event) -> Option<Said> {
    let person = |a: &Author| matches!(a.role, Role::Host | Role::Guest).then(|| a.clone());
    match e {
        Event::Sent {
            text,
            to,
            context,
            author,
            ..
        } => Some(Said {
            text: text.clone(),
            context: context.clone().unwrap_or_default(),
            by: person(author),
            to: Some(to.clone()),
            ..Said::default()
        }),
        Event::Steered {
            text, to, author, ..
        } => Some(Said {
            text: text.clone(),
            by: person(author),
            to: Some(to.clone()),
            mid_work: true,
            ..Said::default()
        }),
        Event::Interrupted { to, author, .. } => Some(Said {
            by: person(author),
            to: Some(to.clone()),
            mid_work: true,
            ..Said::default()
        }),
        Event::Reply { id, text, .. } => Some(Said {
            text: text.clone(),
            answers: Some(format!("message:{id}")),
            // With no task named and the message gone, what the agent worked on isn't known.
            mid_work: true,
            ..Said::default()
        }),
        Event::AgentChat {
            from,
            text,
            reply_to,
            ..
        } => Some(Said {
            text: text.clone(),
            by: from.person.then(|| Author {
                name: from.name.clone(),
                ..Author::default()
            }),
            answers: reply_to.as_ref().map(|id| format!("agent:{id}")),
            // One agent telling another about work it doesn't name.
            mid_work: !from.person,
            ..Said::default()
        }),
        Event::Posted { text, .. } => Some(Said {
            text: text.clone(),
            mid_work: true,
            ..Said::default()
        }),
        Event::Bot {
            id,
            role,
            text,
            author,
            ..
        } if role == "me" => {
            // The Concierge's own handoff is saved with no role that says it is an agent's.
            let handoff = id.starts_with(crate::audit::PLOW_HANDOFF);
            Some(Said {
                text: text.clone(),
                by: person(author).filter(|_| !handoff),
                mid_work: handoff,
                ..Said::default()
            })
        }
        _ => None,
    }
}

/// The id of a message, for an event that is one.
fn id_of(e: &Event) -> Option<&str> {
    match e {
        Event::Sent { id, .. }
        | Event::Steered { id, .. }
        | Event::Interrupted { id, .. }
        | Event::AgentChat { id, .. }
        | Event::Posted { id, .. } => Some(id),
        // An answer to a bot line carries that line's id.
        Event::Bot { id, role, .. } if role == "me" => Some(id),
        _ => None,
    }
}

/// The tasks a message is about: found ones, or none when a name in it is no task Yoke has.
enum About<'b> {
    /// It names none.
    Nothing,
    Beads(Vec<&'b Bead>),
    Unsure,
}

fn about<'b>(said: &Said, beads: Option<&'b [Bead]>) -> About<'b> {
    /// A post in a card's own Discussion opens with that card.
    static OPENS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:@\S+\s+)?re: ((?:task|epic)-[0-9A-Za-z]+(?:\.[0-9]+)*)").expect("valid")
    });
    if let Some(id) = &said.task {
        let bead = beads.and_then(|beads| beads.iter().find(|b| b.id == *id));
        return bead.map_or(About::Unsure, |b| About::Beads(vec![b]));
    }
    let opens = OPENS.captures(&said.text).map(|c| c[1].to_string());
    let words = match &opens {
        Some(card) => card,
        None if accountable::names_a_bead(&said.text) => &said.text,
        None if accountable::names_a_bead(&said.context) => &said.context,
        None => return About::Nothing,
    };
    match beads.and_then(|beads| accountable::beads_named(words, beads)) {
        Some(found) => About::Beads(found),
        None => About::Unsure,
    }
}

/// What a project's records say of its people.
struct People {
    /// Empty when their name can't be read, which leaves out only what turns on it.
    host: String,
    chosen: BTreeMap<String, Entry>,
    members: Vec<Member>,
    names: MemberNames,
}

impl People {
    /// Its open `room`'s people, or else the saved room's. None when a file can't be read: who is
    /// Accountable would be a guess.
    fn read(app_dir: &Path, project: &str, room: Option<&Room>) -> Option<People> {
        let (members, names) = match room {
            Some(r) => (r.members.clone(), r.member_names.clone()),
            None => crate::room::saved_people(app_dir, project).ok()?,
        };
        Some(People {
            host: crate::audit::host_name(app_dir).unwrap_or_default(),
            chosen: accountable::saved(app_dir, project).ok()?,
            members,
            names,
        })
    }

    /// The member with room id `id`, while they may be Accountable.
    fn member(&self, id: &str) -> Option<Named> {
        let choices = accountable::choices(&self.host, &self.members);
        let found = choices.iter().find(|c| c.id() == Some(id))?;
        Some(Named::new(found.name(), Some(id)))
    }

    /// Whether anyone invited goes by `name`, or once did.
    fn invited(&self, name: &str) -> bool {
        let names = self.names.values().flatten();
        (self.members.iter().map(|m| &m.name))
            .chain(names)
            .any(|n| name_key(n) == name_key(name))
    }

    /// Whom `pick` means; none when they may not be Accountable now, which leaves the default. The
    /// host has no room id and is saved by name, so that name is theirs while nobody else has it.
    fn picked(&self, pick: &Entry) -> Option<Named> {
        match pick {
            Entry::Person { id, .. } => self.member(id),
            Entry::Name(name) if name_key(name) == name_key(&self.host) && !self.invited(name) => {
                Some(Named::new(&self.host, None))
            }
            Entry::Name(_) => Some(Named::unknown()),
        }
    }

    /// Who is Accountable for the project itself.
    fn project(&self) -> Named {
        (self.chosen.get(accountable::PROJECT))
            .and_then(|pick| self.picked(pick))
            .unwrap_or_else(|| Named::new(&self.host, None))
    }

    fn accountable(&self, bead: &Bead, beads: &[Bead], authors: &Authors) -> Named {
        self.own(bead, beads, authors, &mut Vec::new())
            .unwrap_or_else(|| self.project())
    }

    /// Who is Accountable for `bead` by its own records or its epic's, in the Board's order; none
    /// when they leave it to the project. `seen` guards against a loop of parents.
    fn own<'b>(
        &self,
        bead: &'b Bead,
        beads: &'b [Bead],
        authors: &Authors,
        seen: &mut Vec<&'b str>,
    ) -> Option<Named> {
        seen.push(&bead.id);
        if let Some(found) = self.chosen.get(&bead.id).and_then(|p| self.picked(p)) {
            return Some(found);
        }
        let epic = (bead.parent.as_deref())
            .filter(|id| !seen.contains(id))
            .and_then(|id| beads.iter().find(|b| b.id == id));
        if let Some(found) = epic.and_then(|e| self.own(e, beads, authors, seen)) {
            return Some(found);
        }
        // bd records only a name. One no person has is an agent's, or the host's when theirs isn't
        // known.
        let creator = bead.created_by.as_deref().unwrap_or_default();
        if !name_key(creator).is_empty()
            && (self.host.is_empty()
                || name_key(creator) == name_key(&self.host)
                || self.invited(creator))
        {
            return Some(Named::unknown());
        }
        accountable::cited(&bead.description).find_map(|id| match authors.get(id)? {
            Wrote::Person(a) if a.role == Role::Guest && !a.id.is_empty() => self.member(&a.id),
            Wrote::Person(a) => Some(person(a, &self.host)),
            Wrote::NoPerson => None,
        })
    }
}

/// Who wrote a message a task cites.
enum Wrote {
    Person(Author),
    /// An agent or Yoke.
    NoPerson,
}

/// The messages the tasks cite that the project's thread still has.
type Authors = HashMap<String, Wrote>;

/// Who `a` is, by what their line says: the host only when it names them, since a line with no
/// author reads as the host's, and an invited person only by room id, since two can share a name.
fn person(a: &Author, host: &str) -> Named {
    match a.role {
        Role::Host if !a.name.trim().is_empty() => Named::new(host, None),
        Role::Guest if !a.id.is_empty() => Named::new(&a.name, Some(&a.id)),
        _ => Named::unknown(),
    }
}

/// The person who wrote the first message `bead` cites. One the thread doesn't have may have been
/// theirs, so nobody after it is called first.
fn first_asked(bead: &Bead, authors: &Authors, host: &str) -> Named {
    for id in accountable::cited(&bead.description) {
        match authors.get(id) {
            Some(Wrote::Person(a)) => return person(a, host),
            Some(Wrote::NoPerson) => {}
            None => break,
        }
    }
    Named::unknown()
}

/// The one all of `found` are, or not known.
fn same(found: impl IntoIterator<Item = Named>) -> Named {
    let mut found = found.into_iter();
    match found.next() {
        Some(first) if found.all(|n| n == first) => first,
        _ => Named::unknown(),
    }
}

/// More entries at once than this, and a thread is read whole instead of once for each.
const FEW: usize = 8;

/// Works out what the entries written together are about, reading each file once.
pub struct Reader<'a> {
    app_dir: &'a Path,
    project: &'a str,
    /// The project's room, when it is open.
    room: Option<&'a Room>,
    threads: Threads,
    /// Whether there are too many entries to look each message up by itself.
    many: bool,
    people: HashMap<String, Option<People>>,
    tasks: HashMap<String, Option<Vec<Bead>>>,
    /// Each thread read whole, as its messages by id.
    whole: HashMap<String, HashMap<String, Event>>,
}

impl<'a> Reader<'a> {
    pub fn new(
        app_dir: &'a Path,
        project: &'a str,
        room: Option<&'a Room>,
        entries: usize,
    ) -> Reader<'a> {
        Reader {
            app_dir,
            project,
            room,
            threads: Threads::new(app_dir),
            many: entries > FEW,
            people: HashMap::new(),
            tasks: HashMap::new(),
            whole: HashMap::new(),
        }
    }

    /// Message `id` as `project`'s thread first has it.
    fn message(&mut self, project: &str, id: &str) -> io::Result<Option<Event>> {
        if !self.many {
            let lines = self.threads.naming(project, id)?.into_iter();
            return Ok(lines.map(|(_, e)| e).find(|e| id_of(e) == Some(id)));
        }
        if !self.whole.contains_key(project) {
            let mut by_id = HashMap::new();
            for e in self.threads.load(project)? {
                if let Some(id) = id_of(&e).map(str::to_string) {
                    by_id.entry(id).or_insert(e);
                }
            }
            self.whole.insert(project.into(), by_id);
        }
        Ok(self.whole.get(project).and_then(|all| all.get(id).cloned()))
    }

    /// The words of the message `link` leads to in the log's own thread.
    fn linked(&mut self, link: &str) -> Option<Said> {
        let (kind, id) = link.split_once(':')?;
        let id = match kind {
            // `<id>:message|<message id>`, or a reply's or a post's.
            "reaction" => id.split_once(':')?.1.split('|').nth(1)?,
            _ => id,
        };
        said(&self.message(self.project, id).ok()??)
    }

    /// Who wrote each message cited by `bead` or anything above it.
    fn authors(&mut self, project: &str, bead: &Bead, beads: &[Bead]) -> io::Result<Authors> {
        let mut out = Authors::new();
        let mut line = vec![bead];
        while let Some(up) = (line.last().and_then(|b| b.parent.as_deref()))
            .and_then(|id| beads.iter().find(|b| b.id == id))
            .filter(|up| !line.iter().any(|b| b.id == up.id))
        {
            line.push(up);
        }
        for id in line.iter().flat_map(|b| accountable::cited(&b.description)) {
            if out.contains_key(id) {
                continue;
            }
            let wrote = match self.message(project, id)? {
                Some(Event::Sent { author, .. } | Event::Steered { author, .. })
                    if matches!(author.role, Role::Host | Role::Guest) =>
                {
                    Wrote::Person(author)
                }
                Some(_) => Wrote::NoPerson,
                None => continue,
            };
            out.insert(id.to_string(), wrote);
        }
        Ok(out)
    }

    /// What an entry is about. `said`: its own words; without them, `link` leads to the message it
    /// is about. `actor`: the person who acted, for one about no message.
    pub fn of(
        &mut self,
        said: Option<&Said>,
        link: Option<&str>,
        actor: Option<&Author>,
    ) -> Subject {
        let is_message = |l: &&str| {
            let kinds = ["message:", "agent:", "posted:", "bot:", "reaction:"];
            kinds.iter().any(|k| l.starts_with(k))
        };
        let mut words = match (said, link.filter(is_message)) {
            (Some(said), _) => said.clone(),
            (None, Some(link)) => match self.linked(link) {
                Some(said) => said,
                None => return Subject::unknown(),
            },
            (None, None) => Said {
                task: link
                    .and_then(|l| l.strip_prefix("task:").or_else(|| l.strip_prefix("epic:")))
                    .map(str::to_string),
                by: actor.cloned(),
                ..Said::default()
            },
        };
        // An answer that names no task is about what it answers. The limit only guards a loop.
        for _ in 0..10 {
            let Some(up) = words.answers.clone() else {
                break;
            };
            if accountable::names_a_bead(&words.text) {
                // Its names are of tasks in the project the message went to.
                let to = self.linked(&up).and_then(|said| said.to);
                words.to = words.to.or(to);
                break;
            }
            match self.linked(&up) {
                Some(said) => words = said,
                None => break,
            }
        }
        let on = words.to.clone().unwrap_or_else(|| self.project.into());
        // Taken out while the messages are read, and put back.
        let room = self.room.filter(|_| on == self.project);
        let people =
            (self.people.remove(&on)).unwrap_or_else(|| People::read(self.app_dir, &on, room));
        let named = words.task.is_some()
            || [&words.text, &words.context]
                .iter()
                .any(|t| accountable::names_a_bead(t));
        let beads = match self.tasks.remove(&on) {
            Some(read) => read,
            None if named => tasks_of(self.app_dir, &on),
            None => None,
        };
        let found = match &people {
            Some(people) => self.found(&words, &on, people, beads.as_deref()),
            None => Subject::unknown(),
        };
        if named {
            self.tasks.insert(on.clone(), beads);
        }
        self.people.insert(on, people);
        found
    }

    fn found(
        &mut self,
        words: &Said,
        on: &str,
        people: &People,
        beads: Option<&[Bead]>,
    ) -> Subject {
        let found = match about(words, beads) {
            About::Unsure => return Subject::unknown(),
            About::Nothing if words.mid_work => return Subject::unknown(),
            About::Nothing => {
                let by = words.by.as_ref();
                return Subject {
                    task: NOT_KNOWN.into(),
                    accountable: if words.joined {
                        Named::unknown()
                    } else {
                        people.project()
                    },
                    first_asked: by.map_or_else(Named::unknown, |a| person(a, &people.host)),
                };
            }
            About::Beads(found) => found,
        };
        let beads = beads.unwrap_or_default();
        let mut accountable = Vec::new();
        let mut asked = Vec::new();
        for b in &found {
            let Ok(authors) = self.authors(on, b, beads) else {
                return Subject::unknown();
            };
            accountable.push(people.accountable(b, beads, &authors));
            asked.push(first_asked(b, &authors, &people.host));
        }
        Subject {
            task: match found[..] {
                [one] => accountable::shown(one),
                _ => NOT_KNOWN.into(),
            },
            accountable: same(accountable),
            first_asked: same(asked),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::{read, record, Actor, Fact};
    use crate::room::{HostRoom, RoomRole};
    use serde_json::json;

    /// DROdio hosts P, shared with Megan, Ana and Ben. Its tasks: `ex1` cites Megan's message;
    /// `ex2`, in Ana's epic `big`, cites none; `ex3` cites one the chat doesn't have, then
    /// Megan's; `ex4` cites an agent's, then the host's.
    fn project() -> (tempfile::TempDir, Threads) {
        let d = tempfile::tempdir().unwrap();
        let write = |name: &str, v: serde_json::Value| {
            crate::store::write_json(&d.path().join(name), &v).unwrap()
        };
        write("config.json", json!({"user_name": "DROdio"}));
        let member = |id: &str, name: &str, role| Member {
            id: id.into(),
            name: name.into(),
            admitted: true,
            role,
            ..Default::default()
        };
        let mut room = crate::room::new_room("P", "http://127.0.0.1:9", "r", "o", 0);
        room.members = vec![
            member("m-megan", "Megan", RoomRole::Collaborator),
            member("m-ana", "Ana", RoomRole::Owner),
            member("m-ben", "Ben", RoomRole::Owner),
        ];
        HostRoom::new(d.path(), room).unwrap();
        let beads: Vec<Bead> = serde_json::from_value(json!([
            {"id": "yoke-ex1", "issue_type": "task", "description": "From msg-01MEGAN."},
            {"id": "yoke-big", "issue_type": "epic", "description": "From msg-01ANA."},
            {"id": "yoke-ex2", "issue_type": "task", "parent": "yoke-big", "description": "No message."},
            {"id": "yoke-ex3", "issue_type": "task", "description": "From msg-01GONE, then msg-01MEGAN."},
            {"id": "yoke-ex4", "issue_type": "task", "description": "msg-01AGENT passed on msg-01HOST."},
            {"id": "yoke-ex5", "issue_type": "task", "description": "msg-01MEGAN again."},
        ]))
        .unwrap();
        read_tasks_with(d.path(), move |p| (p == "P").then(|| beads.clone()));
        let threads = Threads::new(d.path());
        let before = [
            sent("01MEGAN", "Make an export", guest("m-megan", "Megan")),
            sent("01ANA", "A big thing", guest("m-ana", "Ana")),
            sent("01HOST", "Small thing", host()),
            agent("01AGENT", "Noted", None),
        ];
        threads.append("P", &before).unwrap();
        (d, threads)
    }

    fn event(v: serde_json::Value) -> Event {
        serde_json::from_value(v).unwrap()
    }
    fn host() -> serde_json::Value {
        json!({"name": "DROdio", "role": "host"})
    }
    fn guest(id: &str, name: &str) -> serde_json::Value {
        json!({"id": id, "name": name, "role": "guest"})
    }
    fn sent(id: &str, text: &str, by: serde_json::Value) -> Event {
        event(
            json!({"type": "sent", "id": id, "at": 1, "text": text, "to": "P", "label": "P", "author": by}),
        )
    }
    fn agent(id: &str, text: &str, reply_to: Option<&str>) -> Event {
        event(
            json!({"type": "agent_chat", "id": id, "at": 1, "from": {"name": "oak", "project": "P"}, "to": {"name": "elm", "project": "P"}, "text": text, "reply_to": reply_to}),
        )
    }
    fn reply(id: &str, text: &str) -> Event {
        event(
            json!({"type": "reply", "id": id, "at": 2, "file": "r.md", "seq": null, "is_final": true, "text": text}),
        )
    }

    #[test]
    fn an_agent_started_in_a_joined_project_names_no_one_here_as_accountable() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("config.json"), r#"{"user_name":"DROdio"}"#).unwrap();
        let me = Actor {
            id: Some("m-me".into()),
            ..Actor::host(d.path())
        };
        for (project, by, accountable) in [
            ("mine", Actor::host(d.path()), "DROdio"),
            ("joined", me, "Not known"),
        ] {
            let mut fact = Fact::new(1, "start", "Started oak".into(), by);
            fact.link = Some("node-agent:a1".into());
            record_start(d.path(), project, fact).unwrap();
            let e = read(d.path(), project).unwrap().entries.remove(0);
            assert_eq!(e.accountable.as_deref(), Some(accountable), "{project}");
            assert_eq!(e.first_asked_by.as_deref(), Some("DROdio"), "{project}");
            let id = (project == "joined").then_some("m-me");
            assert_eq!(e.first_asked_by_id.as_deref(), id, "{project}");
        }
    }

    /// The task, Accountable person and first asker of the log's latest entry, each person with
    /// their id when they have one.
    fn last(dir: &Path) -> [String; 3] {
        let e = read(dir, "P").unwrap().entries.pop().unwrap();
        let named = |name: Option<String>, id: Option<String>| {
            let name = name.expect("every entry says");
            id.map_or(name.clone(), |id| format!("{name} {id}"))
        };
        [
            e.task.expect("every entry says"),
            named(e.accountable, e.accountable_id),
            named(e.first_asked_by, e.first_asked_by_id),
        ]
    }

    fn entered(d: &Path, threads: &Threads, e: Event) -> [String; 3] {
        threads.append("P", &[e]).unwrap();
        last(d)
    }

    fn pick(d: &Path, picks: serde_json::Value) {
        crate::store::write_json(&d.join("accountable.json"), &json!({ "P": picks })).unwrap();
    }

    #[test]
    fn an_entry_names_its_tasks_accountable_person_and_first_asker_not_the_host() {
        let (d, t) = project();
        let d = d.path();
        assert_eq!(
            entered(d, &t, sent("m1", "Speed up task-ex1", host())),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
        // The agent's answer names no task: it is about the message's.
        assert_eq!(
            entered(d, &t, reply("m1", "Done")),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
        // Its epic's person, though nobody is on record as asking for the task itself.
        assert_eq!(
            entered(d, &t, sent("m2", "And task-ex2?", host())),
            ["task-ex2", "Ana m-ana", "Not known"]
        );
        assert_eq!(
            entered(d, &t, sent("m3", "Start epic-ex4", host())),
            ["task-ex4", "DROdio", "DROdio"]
        );
        // Someone picked for the task, who isn't who asked. A later entry says so; what is
        // written stays.
        pick(d, json!({"yoke-ex1": {"id": "m-ben", "name": "Ben"}}));
        assert_eq!(
            entered(d, &t, reply("m1", "One more")),
            ["task-ex1", "Ben m-ben", "Megan m-megan"]
        );
        let log = read(d, "P").unwrap();
        assert_eq!(log.broken_at, None);
        assert_eq!(log.entries[4].accountable.as_deref(), Some("Megan"));
    }

    #[test]
    fn what_the_records_dont_say_is_not_known_and_never_the_host() {
        let (d, t) = project();
        let d = d.path();
        let unknown = ["Not known", "Not known", "Not known"];
        // A task that isn't in the list Yoke last read.
        assert_eq!(entered(d, &t, sent("m1", "Do task-zz9", host())), unknown);
        // The first message cited isn't in the chat, so nobody after it is called first.
        assert_eq!(
            entered(d, &t, sent("m2", "Do task-ex3", host())),
            ["task-ex3", "Megan m-megan", "Not known"]
        );
        // A reply to a message the chat doesn't have.
        assert_eq!(entered(d, &t, reply("lost", "Done")), unknown);
        // An agent telling another about work it doesn't name, and a post.
        assert_eq!(entered(d, &t, agent("c1", "Merged", None)), unknown);
        assert_eq!(
            entered(
                d,
                &t,
                event(
                    json!({"type": "posted", "id": "p1", "at": 1, "file": "p.md", "text": "Shipped"})
                )
            ),
            unknown
        );
        // A room file that can't be read.
        std::fs::write(crate::room::path(d, "P"), "{").unwrap();
        assert_eq!(entered(d, &t, sent("m3", "Do task-ex1", host())), unknown);
    }

    #[test]
    fn a_steer_or_an_interruption_never_credits_who_made_it_with_the_agents_work() {
        let (d, t) = project();
        let d = d.path();
        let steer = |id: &str, text: &str| {
            event(
                json!({"type": "steered", "id": id, "at": 1, "text": text, "to": "P", "label": "P", "cook": "oak", "entered": true, "author": guest("m-ana", "Ana")}),
            )
        };
        assert_eq!(
            entered(d, &t, steer("s1", "Faster")),
            ["Not known", "Not known", "Not known"]
        );
        assert_eq!(
            entered(d, &t, steer("s2", "Go back to task-ex1")),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
        assert_eq!(
            entered(
                d,
                &t,
                event(
                    json!({"type": "interrupted", "id": "i1", "at": 1, "to": "P", "label": "P", "cook": "oak", "author": host()})
                )
            ),
            ["Not known", "Not known", "Not known"]
        );
    }

    #[test]
    fn a_message_about_no_task_is_its_senders_and_the_projects_accountable_persons() {
        let (d, t) = project();
        let d = d.path();
        assert_eq!(
            entered(d, &t, sent("m1", "Hello", guest("m-megan", "Megan"))),
            ["Not known", "DROdio", "Megan m-megan"]
        );
        pick(d, json!({"": {"id": "m-ana", "name": "Ana"}}));
        for e in [
            reply("m1", "Hi"),
            event(json!({"type": "cancelled", "id": "m1", "at": 3})),
            event(
                json!({"type": "reaction", "id": "r1", "at": 3, "target": "reply|m1|r.md", "emoji": "👍", "on": true, "author": host()}),
            ),
            event(
                json!({"type": "asked_again", "id": "m1", "at": 3, "resent": false, "author": host()}),
            ),
        ] {
            assert_eq!(
                entered(d, &t, e),
                ["Not known", "Ana m-ana", "Megan m-megan"]
            );
        }
        // Many lines at once, as a moved project's chat brings, say the same as one by one.
        let many: Vec<_> = (0..20).map(|i| reply("m1", &format!("Part {i}"))).collect();
        t.append("P", &many).unwrap();
        for e in read(d, "P").unwrap().entries.iter().rev().take(20) {
            assert_eq!(e.first_asked_by.as_deref(), Some("Megan"));
            assert_eq!(e.accountable.as_deref(), Some("Ana"));
        }
        // Something the host did outside the chat.
        let mut started = Fact::new(
            4,
            "start",
            "Started oak".into(),
            Actor::person(&Author {
                name: "DROdio".into(),
                ..Author::default()
            }),
        );
        started.link = Some("node-agent:oak".into());
        record(d, "P", &[started]).unwrap();
        assert_eq!(last(d), ["Not known", "Ana m-ana", "DROdio"]);
    }

    #[test]
    fn several_tasks_give_only_what_they_agree_on_and_a_cards_discussion_is_about_that_card() {
        let (d, t) = project();
        let d = d.path();
        assert_eq!(
            entered(d, &t, sent("m1", "Do task-ex1 and task-ex5", host())),
            ["Not known", "Megan m-megan", "Megan m-megan"]
        );
        assert_eq!(
            entered(d, &t, sent("m2", "Do task-ex1 and task-ex4", host())),
            ["Not known", "Not known", "Not known"]
        );
        assert_eq!(
            entered(
                d,
                &t,
                sent("m3", "@oak re: epic-big Split task-ex1 out", host())
            ),
            ["epic-big", "Ana m-ana", "Ana m-ana"]
        );
        // The card they had selected, when the words name none.
        let mut picked = sent("m4", "Go", host());
        if let Event::Sent { context, .. } = &mut picked {
            *context = Some("Selected: task-ex1".into());
        }
        assert_eq!(
            entered(d, &t, picked),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
    }

    #[test]
    fn a_line_that_doesnt_say_who_wrote_it_credits_nobody() {
        let (d, t) = project();
        let d = d.path();
        // No author, and an invited person with only a name another member has.
        for (id, by) in [("m1", json!({})), ("m2", guest("", "Megan"))] {
            assert_eq!(
                entered(d, &t, sent(id, "Hello", by)),
                ["Not known", "DROdio", "Not known"]
            );
        }
        // An agent's own message, cited before the host's, is no person's ask.
        let by_agent = json!({"name": "oak", "role": "agent"});
        t.append("P", &[sent("01AGENT2", "Noted", by_agent)])
            .unwrap();
        let mut beads = tasks_of(d, "P").unwrap();
        beads[0].description = "msg-01AGENT2 passed on msg-01HOST.".into();
        read_tasks_with(d, move |_| Some(beads.clone()));
        assert_eq!(
            entered(d, &t, sent("m3", "Do task-ex1", host())),
            ["task-ex1", "DROdio", "DROdio"]
        );
    }

    #[test]
    fn a_link_to_an_epic_is_about_that_epic() {
        let (d, _t) = project();
        let mut f = Fact::new(
            1,
            "secret_link",
            "oak made a link".into(),
            Actor::agent("oak"),
        );
        f.link = Some("epic:yoke-big".into());
        record(d.path(), "P", &[f]).unwrap();
        assert_eq!(last(d.path()), ["epic-big", "Ana m-ana", "Ana m-ana"]);
    }

    #[test]
    fn the_open_rooms_people_count_before_its_file_does() {
        let (d, _t) = project();
        let d = d.path();
        pick(d, json!({"": {"id": "m-cy", "name": "Cy"}}));
        let f = || [Fact::new(1, "post", "Posted".into(), Actor::agent("oak"))];
        record(d, "P", &f()).unwrap();
        assert_eq!(last(d)[1], "DROdio", "the saved room has no Cy");
        let mut open = HostRoom::load(d, "P").unwrap().unwrap().room;
        open.members.push(Member {
            id: "m-cy".into(),
            name: "Cy".into(),
            admitted: true,
            role: RoomRole::Owner,
            ..Default::default()
        });
        crate::audit::record_in_room(d, "P", &f(), &open).unwrap();
        assert_eq!(last(d)[1], "Cy m-cy");
    }

    #[test]
    fn a_change_on_the_board_is_about_the_task_changed() {
        let (d, _t) = project();
        let d = d.path();
        crate::audit::host_changed_task(d, "P", "yoke-ex1", 5);
        assert_eq!(last(d), ["task-ex1", "Megan m-megan", "Megan m-megan"]);
        crate::audit::host_changed_task(d, "P", "yoke-big", 6);
        assert_eq!(last(d), ["epic-big", "Ana m-ana", "Ana m-ana"]);
        // Only the whole id is that task, and one Yoke hasn't read has nobody's name.
        for id in ["ex1", "other-ex1", "yoke-zz9"] {
            crate::audit::host_changed_task(d, "P", id, 7);
            assert_eq!(last(d), ["Not known", "Not known", "Not known"]);
        }
    }

    /// Someone else let in to P's room.
    fn join(d: &Path, id: &str, name: &str) {
        let file = crate::room::path(d, "P");
        let mut room: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let mut member = room["members"][0].clone();
        member["id"] = json!(id);
        member["name"] = json!(name);
        room["members"].as_array_mut().unwrap().push(member);
        crate::store::write_json(&file, &room).unwrap();
    }

    /// P's `ex1` with `by` as its creator and `description`, in place of the whole list.
    fn only_task(d: &Path, by: Option<&str>, description: &str) {
        let bead: Bead = serde_json::from_value(
            json!({"id": "yoke-ex1", "issue_type": "task", "created_by": by, "description": description}),
        )
        .unwrap();
        read_tasks_with(d, move |_| Some(vec![bead.clone()]));
    }

    #[test]
    fn with_no_name_for_the_host_only_people_known_by_room_id_are_named() {
        let (d, t) = project();
        let d = d.path();
        std::fs::remove_file(d.join("config.json")).unwrap();
        assert_eq!(
            entered(d, &t, sent("m1", "Hello", guest("m-megan", "Megan"))),
            ["Not known", "Not known", "Megan m-megan"]
        );
        pick(d, json!({"": {"id": "m-ben", "name": "Ben"}}));
        assert_eq!(
            entered(d, &t, sent("m2", "Hello", host())),
            ["Not known", "Ben m-ben", "Not known"]
        );
        // Its creator, whom no one invited is called, may be the host.
        only_task(d, Some("DROdio"), "From msg-01MEGAN.");
        assert_eq!(
            entered(d, &t, sent("m3", "Do task-ex1", host())),
            ["task-ex1", "Not known", "Megan m-megan"]
        );
    }

    #[test]
    fn a_name_with_no_room_id_makes_nobody_accountable() {
        let (d, t) = project();
        let d = d.path();
        let mut n = 0;
        let mut ask = |text: &str| {
            n += 1;
            let [_, accountable, _] = entered(d, &t, sent(&format!("m{n}"), text, host()));
            accountable
        };
        // A pick kept by name, for the task and for the project.
        pick(d, json!({"yoke-ex1": "Megan", "": "Ana"}));
        assert_eq!(ask("Do task-ex1"), "Not known");
        assert_eq!(ask("Hello"), "Not known");
        // One kept by name for its epic isn't passed over for the project's either.
        pick(d, json!({"yoke-big": "Ben"}));
        assert_eq!(ask("Do task-ex2"), "Not known");
        pick(d, json!({}));
        // bd's creator is a name, the host's too. An agent's leaves it to who asked.
        for (by, who) in [
            ("Ben", "Not known"),
            ("drodio", "Not known"),
            ("oak", "Megan m-megan"),
        ] {
            only_task(d, Some(by), "From msg-01MEGAN.");
            assert_eq!(ask("Do task-ex1"), who, "{by}");
        }
        // A message whose invited author has no room id.
        t.append("P", &[sent("01NAMED", "Please", guest("", "Megan"))])
            .unwrap();
        only_task(d, None, "From msg-01NAMED, then msg-01ANA.");
        assert_eq!(ask("Do task-ex1"), "Not known");
    }

    #[test]
    fn two_people_with_one_name_are_told_apart_by_room_id_or_not_at_all() {
        let (d, t) = project();
        let d = d.path();
        let mut n = 0;
        let mut ask = || {
            n += 1;
            let sent = sent(&format!("m{n}"), "Do task-ex1", host());
            let [_, accountable, _] = entered(d, &t, sent);
            accountable
        };
        join(d, "m-megan2", "Megan");
        pick(d, json!({"yoke-ex1": "Megan"}));
        assert_eq!(ask(), "Not known");
        pick(d, json!({"yoke-ex1": {"id": "m-megan2", "name": "Megan"}}));
        assert_eq!(ask(), "Megan m-megan2");
        // The host is picked by name, which is theirs until someone invited has it too.
        pick(d, json!({"yoke-ex1": "DROdio"}));
        assert_eq!(ask(), "DROdio");
        join(d, "m-dro", "drodio");
        assert_eq!(ask(), "Not known");
    }

    #[test]
    fn a_reply_that_names_a_task_is_about_that_task() {
        let (d, t) = project();
        let d = d.path();
        let ex4 = ["task-ex4", "DROdio", "DROdio"];
        t.append(
            "P",
            &[
                sent("m1", "Go ahead", guest("m-megan", "Megan")),
                sent("m2", "Start task-ex1", host()),
            ],
        )
        .unwrap();
        assert_eq!(entered(d, &t, reply("m1", "Finished task-ex4")), ex4);
        assert_eq!(entered(d, &t, reply("m2", "Finished task-ex4")), ex4);
        // One that names none is about the message's.
        assert_eq!(
            entered(d, &t, reply("m2", "Finished")),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
        // The message went to another project, whose task by that name isn't this one's.
        let mut elsewhere = sent("m3", "Go ahead", host());
        if let Event::Sent { to, .. } = &mut elsewhere {
            *to = "Q".into();
        }
        t.append("P", &[elsewhere]).unwrap();
        assert_eq!(
            entered(d, &t, reply("m3", "Finished task-ex1")),
            ["Not known", "Not known", "Not known"]
        );
    }

    #[test]
    fn the_concierges_handoff_is_not_the_hosts_ask() {
        let (d, t) = project();
        let d = d.path();
        let bot = |id: &str, from: &str| {
            event(
                json!({"type": "bot", "id": id, "at": 1, "alias": "ap", "role": "me", "from": from, "text": "@ap Look into this", "author": {"name": from}}),
            )
        };
        assert_eq!(
            entered(d, &t, bot("plow-outbox-a.md", "Concierge")),
            ["Not known", "Not known", "Not known"]
        );
        assert_eq!(
            entered(d, &t, bot("b1", "DROdio")),
            ["Not known", "DROdio", "DROdio"]
        );
    }

    #[test]
    fn an_agents_answer_is_about_what_it_answers() {
        let (d, t) = project();
        let d = d.path();
        t.append("P", &[agent("c1", "Review task-ex1", None)])
            .unwrap();
        assert_eq!(
            entered(d, &t, agent("c2", "Looks right", Some("c1"))),
            ["task-ex1", "Megan m-megan", "Megan m-megan"]
        );
    }
}
