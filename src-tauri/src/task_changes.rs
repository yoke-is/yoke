//! Tasks that became blocked or done, and which of a room's members to tell: the one Accountable
//! for it and those on its Informed list. The host's app works this out from its own task list. A
//! guest's is cut to fit a frame, and a finished task is the first to go. Also, who of a room's
//! members the host put on a task's Consulted or Informed list since the last look, so each is told
//! once that the host is consulting them, or keeping them informed.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::arci_lists::{Entry, Lists};
use crate::beads::Bead;
use crate::bridge::Result;
use crate::chat::{Author, Event};
use crate::room::Member;

/// How many changes go with the tasks, for guests who were away.
const KEPT: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Blocked,
    Done,
}

/// Why a member is told.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Why {
    Accountable,
    Informed,
    /// They sent a chat message that a comment on it cites: their ask was added to it.
    Asked,
}

/// A task that became blocked or done, and still is. Its title and people are as of the last look.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    /// When, in milliseconds since the epoch. Each change's is later than the one before it, so a
    /// guest's Yoke knows what it has told by the last.
    pub at: u64,
    pub id: String,
    pub title: String,
    pub to: State,
    /// Member id → why they are told.
    pub tell: BTreeMap<String, Why>,
}

/// Which of a task's lists someone was put on.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum List {
    Consulted,
    Informed,
}

/// Members the host put on a task's (or epic's) Consulted or Informed list, still on it. Its title
/// is as of the last look.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Added {
    /// When, from the same clock as `Change::at`, so a guest's Yoke knows what it has told by the
    /// last of either.
    pub at: u64,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub epic: bool,
    pub list: List,
    /// Who put them there: the host, whose window alone changes the lists.
    pub by: String,
    /// Member ids.
    pub to: Vec<String>,
}

/// The members a task's lists named at a look.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Listed {
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    consulted: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    informed: BTreeSet<String>,
}

impl Listed {
    fn on(&self, list: List) -> &BTreeSet<String> {
        match list {
            List::Consulted => &self.consulted,
            List::Informed => &self.informed,
        }
    }
}

/// A room's changes. Saved with the room, so what changes while the host's Yoke restarts is told.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Changes {
    /// The latest ones, sent with the tasks.
    pub latest: Vec<Change>,
    /// Each task's state at the last look. A task not in it is new, and a new task isn't news.
    was: BTreeMap<String, Option<State>>,
    /// The last change's `at`, also once it has left `latest`.
    at: u64,
    /// For each task in `latest`, the chat messages its plain comments cite (`asked_in`): asks
    /// added to it after it was filed. Read once, when it changes, and kept on this Mac.
    #[serde(default)]
    asks: BTreeMap<String, Vec<String>>,
    /// How many looks in a row could not read each due task's comments.
    #[serde(default)]
    tries: BTreeMap<String, u32>,
    /// The latest members put on a list, sent with the tasks like `latest`.
    #[serde(default)]
    pub added: Vec<Added>,
    /// Task id → the members its lists named at the last look, for tasks whose lists name one.
    /// None until a look has read them: those on a list before then weren't just put there.
    #[serde(default)]
    listed: Option<BTreeMap<String, Listed>>,
}

/// After this many looks that couldn't read its comments, a task is noted without its asks.
const TRIES: u32 = 3;

/// Whom a project's tasks concern, as kept on the host's Mac.
pub struct Picks {
    /// The host's name.
    host: String,
    /// Bead id → who was chosen as Accountable for it, and the project's own pick under
    /// `accountable::PROJECT`, which tasks with no other default fall back to.
    chosen: BTreeMap<String, Entry>,
    lists: BTreeMap<String, Lists>,
}

/// What the host's app has of a project at one look.
pub struct Look<'a> {
    pub beads: &'a [Bead],
    /// For the tasks `Changes::due` named whose comments were tried, the chat messages they
    /// cite, or None when they couldn't be read. A due task not in it wasn't tried this look.
    pub asks: &'a BTreeMap<String, Option<Vec<String>>>,
    pub picks: &'a Picks,
    /// The project's thread.
    pub events: &'a [Event],
    pub members: &'a [Member],
    pub member_names: &'a crate::accountable::MemberNames,
}

/// The chat messages that comments cite as asks, in order: a comment that starts `Log: ` is an
/// agent's status note, and one that starts `Unblock: ` an agent's ask of the host, so what
/// either names isn't someone's ask. Any other comment's citation counts,
/// so one that names a message for another reason ("conflicts with msg-…") tells its sender too:
/// a notice too many, never a decision.
pub fn asked_in<'t>(comments: impl IntoIterator<Item = &'t str>) -> Vec<String> {
    let mut asks: Vec<String> = Vec::new();
    for text in comments.into_iter().filter(|t| {
        let t = t.trim_start();
        !t.starts_with("Log: ") && !t.starts_with("Unblock: ")
    }) {
        for id in crate::accountable::cited(text) {
            if !asks.iter().any(|a| a == id) {
                asks.push(id.to_string());
            }
        }
    }
    asks
}

impl Changes {
    /// The tasks that `note` would find newly blocked or done in `beads`: the ones whose comments
    /// to read before it, which is slow, so the room reads them unlocked. `note` notes only those
    /// whose comments were read (`Look::asks` has them), so the rest stay due.
    /// Those tried least come first, so a task that can't be read doesn't hold up the rest.
    pub fn due(&self, beads: &[Bead]) -> Vec<String> {
        let by_id: HashMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
        let mut due: Vec<String> = (beads.iter())
            .filter(|b| b.issue_type != "epic" && !improvement_note(b))
            .filter(|b| {
                let now = state(b, &by_id);
                now.is_some() && self.was.get(&b.id).is_some_and(|was| *was != now)
            })
            .map(|b| b.id.clone())
            .collect();
        due.sort_by_key(|id| self.tries.get(id).copied().unwrap_or(0));
        due
    }

    /// Adds what became blocked or done since the last look, and brings the rest up to date.
    pub fn note(&mut self, look: &Look, now: u64) {
        let by_id: HashMap<&str, &Bead> = look.beads.iter().map(|b| (b.id.as_str(), b)).collect();
        let read = (look.asks.iter()).filter_map(|(id, asks)| Some((id.clone(), asks.clone()?)));
        self.asks.extend(read);
        let states = task_states(&by_id);
        // A guest back after a while is told only what is still so: a task may have been unblocked,
        // renamed or given to someone else.
        self.latest.retain_mut(|c| {
            if states.get(c.id.as_str()) != Some(&Some(c.to)) {
                return false;
            }
            let b = by_id[c.id.as_str()];
            if improvement_note(b) {
                return false;
            }
            c.title.clone_from(&b.title);
            c.tell = look.concerned(b, &by_id, self.asks.get(&c.id));
            !c.tell.is_empty()
        });
        let mut unread = std::collections::HashSet::new();
        for b in look.beads {
            let Some(Some(to)) = states.get(b.id.as_str()).copied() else {
                continue;
            };
            if (self.was.get(&b.id)).is_none_or(|was| *was == Some(to)) || improvement_note(b) {
                continue;
            }
            // Its comments weren't read: it stays due, to be read and noted at a later look. One
            // tried too often and still unreadable is noted without them.
            match look.asks.get(&b.id) {
                Some(Some(_)) => {}
                Some(None) if *self.tries.entry(b.id.clone()).or_default() + 1 >= TRIES => {}
                tried => {
                    if tried.is_some() {
                        *self.tries.entry(b.id.clone()).or_default() += 1;
                    }
                    unread.insert(b.id.as_str());
                    continue;
                }
            }
            let tell = look.concerned(b, &by_id, self.asks.get(&b.id));
            if tell.is_empty() {
                continue;
            }
            self.at = now.max(self.at + 1);
            self.latest.push(Change {
                at: self.at,
                id: b.id.clone(),
                title: b.title.clone(),
                to,
                tell,
            });
        }
        let old = self.latest.len().saturating_sub(KEPT);
        self.latest.drain(..old);
        let latest = &self.latest;
        self.asks.retain(|id, _| latest.iter().any(|c| c.id == *id));
        let mut was: BTreeMap<String, Option<State>> = (states.into_iter())
            .map(|(id, state)| (id.to_string(), state))
            .collect();
        for id in &unread {
            if let Some(before) = self.was.get(*id) {
                was.insert(id.to_string(), *before);
            }
        }
        self.was = was;
        self.tries.retain(|id, _| unread.contains(id.as_str()));
        self.note_added(look, now);
    }

    /// Adds who was put on a task's Consulted or Informed list since the last look, and keeps
    /// only those still on it.
    fn note_added(&mut self, look: &Look, now: u64) {
        let listed: BTreeMap<String, Listed> = (look.beads.iter())
            .filter_map(|b| {
                let lists = look.picks.lists.get(&b.id)?;
                let on = Listed {
                    consulted: look.members_on(&lists.consulted),
                    informed: look.members_on(&lists.informed),
                };
                (on != Listed::default()).then(|| (b.id.clone(), on))
            })
            .collect();
        let by_id: HashMap<&str, &Bead> = look.beads.iter().map(|b| (b.id.as_str(), b)).collect();
        // A task missing from one look and back at the next isn't new to its lists: what they
        // named is kept while its lists are.
        let mut listed = listed;
        for (id, on) in self.listed.iter().flatten() {
            if !by_id.contains_key(id.as_str()) && look.picks.lists.contains_key(id) {
                listed.entry(id.clone()).or_insert_with(|| on.clone());
            }
        }
        // News of a task missing from this look waits with its lists, under its last title.
        self.added.retain_mut(|a| {
            let Some(on) = listed.get(&a.id) else {
                return false;
            };
            if let Some(b) = by_id.get(a.id.as_str()) {
                a.title.clone_from(&b.title);
            }
            a.to.retain(|m| on.on(a.list).contains(m));
            !a.to.is_empty()
        });
        if let Some(before) = &self.listed {
            for b in look.beads {
                let Some(on) = listed.get(&b.id) else {
                    continue;
                };
                let was = before.get(&b.id).cloned().unwrap_or_default();
                for list in [List::Consulted, List::Informed] {
                    let to: Vec<String> = on.on(list).difference(was.on(list)).cloned().collect();
                    if to.is_empty() {
                        continue;
                    }
                    self.at = now.max(self.at + 1);
                    self.added.push(Added {
                        at: self.at,
                        id: b.id.clone(),
                        title: b.title.clone(),
                        epic: b.issue_type == "epic",
                        list,
                        by: look.picks.host.clone(),
                        to,
                    });
                }
            }
        }
        // Someone put on more than `KEPT` lists at one look is told of the latest only.
        let old = self.added.len().saturating_sub(KEPT);
        self.added.drain(..old);
        self.listed = Some(listed);
    }
}

/// An agent's note on how the swarm itself works (label `retro`): its changes are no one's news.
fn improvement_note(b: &Bead) -> bool {
    b.labels.iter().any(|l| l == "retro")
}

/// Each task's (not epic's) state among `beads`: blocked, done or neither.
pub(crate) fn task_states<'a>(
    beads: &HashMap<&'a str, &'a Bead>,
) -> HashMap<&'a str, Option<State>> {
    beads
        .iter()
        .filter(|(_, b)| b.issue_type != "epic")
        .map(|(&id, b)| (id, state(b, beads)))
        .collect()
}

/// As the Board's columns have it (`columnOf` in src/boardLogic.ts).
fn state(b: &Bead, by_id: &HashMap<&str, &Bead>) -> Option<State> {
    let open = |id: &str| by_id.get(id).is_some_and(|b| b.status != "closed");
    let held = |label: &String| {
        matches!(
            label.as_str(),
            "needs-you" | "one-reading" | "blocked" | "stalled"
        )
    };
    if b.status == "closed" {
        Some(State::Done)
    } else if b.status == "blocked"
        || b.labels.iter().any(held)
        || (b.dependencies.iter()).any(|d| d.dep_type == "blocks" && open(&d.depends_on_id))
    {
        Some(State::Blocked)
    } else {
        None
    }
}

impl Picks {
    pub fn read(dir: &Path, project: &str, host: String) -> Result<Picks> {
        Ok(Picks {
            host,
            chosen: crate::accountable::saved(dir, project)?,
            lists: crate::arci_lists::list(dir, project)?,
        })
    }
}

/// Who wrote chat message `id` in `events`, when a person did (`messageAuthor` in src/chat.ts).
pub fn message_author<'a>(events: &'a [Event], id: &str) -> Option<&'a Author> {
    events.iter().find_map(|e| match e {
        // Yoke's own notices are no one's ask.
        Event::Sent { id: i, author, .. } | Event::Steered { id: i, author, .. }
            if i == id && author.role != crate::chat::Role::Notice =>
        {
            Some(author)
        }
        _ => None,
    })
}

impl<'a> Look<'a> {
    /// The ids of the admitted members `entries` name; the host goes by name and isn't one.
    fn members_on(&self, entries: &[Entry]) -> BTreeSet<String> {
        let host = self.picks.host.trim().to_lowercase();
        (entries.iter())
            .filter_map(|entry| match entry {
                Entry::Person { id, .. } => self.members.iter().find(|m| m.admitted && m.id == *id),
                Entry::Name(name) if name.trim().to_lowercase() != host => {
                    crate::accountable::member_for_identity(
                        self.members,
                        self.member_names,
                        name,
                        None,
                    )
                }
                Entry::Name(_) => None,
            })
            .map(|m| m.id.clone())
            .collect()
    }

    fn author(&self, id: &str) -> Option<&'a Author> {
        message_author(self.events, id)
    }

    /// The members to tell of `b`, with Accountable taking precedence over Informed, and Informed
    /// over having sent one of the messages in `asks`.
    fn concerned(
        &self,
        b: &Bead,
        by_id: &HashMap<&str, &Bead>,
        asks: Option<&Vec<String>>,
    ) -> BTreeMap<String, Why> {
        let picks = self.picks;
        let author = |id: &str| self.author(id);
        let accountable = crate::accountable::person_for(
            b,
            by_id,
            &picks.chosen,
            &picks.host,
            self.members,
            self.member_names,
            author,
        );
        let informed = picks.lists.get(&b.id).map_or(&[][..], |l| &l.informed);
        let informed_ids = self.members_on(informed);
        // A person's message carries their room id; the host's carries none.
        let asked_by: std::collections::BTreeSet<&str> = (asks.into_iter().flatten())
            .filter_map(|id| self.author(id))
            .filter(|by| !by.id.is_empty())
            .map(|by| by.id.as_str())
            .collect();
        let mut tell = BTreeMap::new();
        for m in self.members.iter().filter(|m| m.admitted) {
            if accountable.is_some_and(|person| person.id == m.id) {
                tell.insert(m.id.clone(), Why::Accountable);
            } else if informed_ids.contains(&m.id) {
                tell.insert(m.id.clone(), Why::Informed);
            } else if asked_by.contains(m.id.as_str()) {
                tell.insert(m.id.clone(), Why::Asked);
            }
        }
        tell
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room::RoomRole;
    use serde_json::json;

    fn member(id: &str, name: &str, admitted: bool, role: RoomRole) -> Member {
        Member {
            id: id.into(),
            name: name.into(),
            photo: None,
            admitted,
            role,
            returning: false,
            asked_again: false,
            joined: None,
        }
    }

    /// The host Dan's app, which looks at the tasks once a second.
    struct Host {
        members: Vec<Member>,
        picks: Picks,
        events: Vec<Event>,
        /// Each task's comments, read as the room reads them: only for the tasks `due` names.
        comments: BTreeMap<String, Vec<String>>,
        /// Tasks whose comments can't be read now.
        unreadable: Vec<String>,
        /// The most tasks whose comments one look tries.
        per_look: usize,
        changes: Changes,
        now: u64,
    }

    impl Host {
        /// Ana is the only guest, and is Informed of each of `tasks`.
        fn informing_ana(tasks: &[&str]) -> Host {
            let ana = Lists {
                informed: vec!["Ana".into()],
                ..Default::default()
            };
            Host {
                members: vec![member("m1", "Ana", true, RoomRole::Viewer)],
                picks: Picks {
                    host: "Dan".into(),
                    chosen: BTreeMap::new(),
                    lists: tasks.iter().map(|t| (t.to_string(), ana.clone())).collect(),
                },
                events: Vec::new(),
                comments: BTreeMap::new(),
                unreadable: Vec::new(),
                per_look: usize::MAX,
                changes: Changes::default(),
                now: 1_000,
            }
        }

        fn look(&mut self, tasks: &serde_json::Value) -> Vec<(&str, State)> {
            self.now += 1_000;
            let beads: Vec<Bead> = Vec::deserialize(tasks).unwrap();
            let asks = (self.changes.due(&beads).into_iter())
                .take(self.per_look)
                .map(|id| {
                    let said = self.comments.get(&id).into_iter().flatten();
                    let asks = asked_in(said.map(String::as_str));
                    let read = !self.unreadable.contains(&id);
                    (id, read.then_some(asks))
                })
                .collect();
            let look = Look {
                beads: &beads,
                asks: &asks,
                picks: &self.picks,
                events: &self.events,
                members: &self.members,
                member_names: &BTreeMap::new(),
            };
            self.changes.note(&look, self.now);
            let latest = self.changes.latest.iter();
            latest.map(|c| (c.id.as_str(), c.to)).collect()
        }
    }

    #[test]
    fn the_mock_sends_changes_as_the_host_does() {
        // dev/mock.ts returns these from room_task_changes: each must be a whole Change, no more.
        let mock: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/room-task-changes.json"))
                .unwrap();
        for sent in mock.as_array().unwrap() {
            let change: Change = serde_json::from_value(sent.clone())
                .unwrap_or_else(|e| panic!("the mock's {sent} isn't a Change: {e}"));
            assert_eq!(&serde_json::to_value(change).unwrap(), sent);
        }
    }

    #[test]
    fn the_mock_sends_who_was_put_on_a_list_as_the_host_does() {
        let mock: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/room-task-added.json")).unwrap();
        for sent in mock.as_array().unwrap() {
            let added: Added = serde_json::from_value(sent.clone())
                .unwrap_or_else(|e| panic!("the mock's {sent} isn't an Added: {e}"));
            assert_eq!(&serde_json::to_value(added).unwrap(), sent);
        }
    }

    #[test]
    fn what_changed_is_what_the_board_says_changed() {
        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/task-changes.json")).unwrap();
        let every: Vec<_> = ["before", "after"]
            .iter()
            .flat_map(|list| shared[list].as_array().unwrap())
            .map(|b| b["id"].as_str().unwrap())
            .collect();
        let mut host = Host::informing_ana(&every);
        assert_eq!(host.look(&shared["before"]), []);
        let changes: BTreeMap<_, _> = host.look(&shared["after"]).into_iter().collect();
        assert_eq!(json!(changes), shared["changes"]);
    }

    #[test]
    fn the_accountable_member_and_the_informed_ones_are_told_and_no_one_else() {
        let mut host = Host::informing_ana(&[]);
        host.members = vec![
            member("m1", "Ana", true, RoomRole::Owner),
            member("m2", "ben", true, RoomRole::Viewer),
            member("m3", "Cy", true, RoomRole::Collaborator),
            member("m4", "Di", false, RoomRole::Collaborator),
            member("m5", "", true, RoomRole::Collaborator),
        ];
        host.picks.chosen.insert("t".into(), "Ana".into());
        let informed = ["Ana", "Ben ", "Di", "fern", ""].map(Entry::from).to_vec();
        let consulted = vec!["Cy".into()];
        host.picks.lists.insert(
            "t".into(),
            Lists {
                consulted,
                informed,
            },
        );
        host.look(&json!([{"id": "t", "title": "Ship it"}]));
        host.look(&json!([{"id": "t", "title": "Ship it", "status": "closed"}]));
        assert_eq!(
            json!(host.changes.latest),
            json!([{"at": 3_000, "id": "t", "title": "Ship it", "to": "done", "tell": {"m1": "accountable", "m2": "informed"}}])
        );
    }

    #[test]
    fn an_improvement_note_finishing_tells_no_one() {
        let mut host = Host::informing_ana(&["t", "r"]);
        host.picks.chosen.insert("r".into(), "Ana".into());
        host.look(&json!([{"id": "t", "title": "Ship it"}, {"id": "r", "title": "Retro: x", "labels": ["retro"]}]));
        let done = host.look(&json!([
            {"id": "t", "title": "Ship it", "status": "closed"},
            {"id": "r", "title": "Retro: x", "labels": ["retro"], "status": "closed"},
        ]));
        assert_eq!(done, [("t", State::Done)]);
        let reopened = json!([
            {"id": "t", "title": "Ship it", "status": "closed", "labels": ["retro"]},
            {"id": "r", "title": "Retro: x", "labels": ["retro"]},
        ]);
        // One relabelled as a note after it was told leaves the list the guests get.
        assert_eq!(host.look(&reopened), []);
        let closed =
            json!([{"id": "r", "title": "Retro: x", "labels": ["retro"], "status": "closed"}]);
        let closed: Vec<Bead> = Vec::deserialize(&closed).unwrap();
        // Nor are its comments read for asks.
        assert_eq!(host.changes.due(&closed), Vec::<String>::new());
    }

    #[test]
    fn a_shared_name_doesnt_make_a_viewer_or_the_hosts_namesake_accountable() {
        let mut host = Host::informing_ana(&["informed"]);
        host.members = vec![
            member("m1", "Ana", true, RoomRole::Collaborator),
            member("m2", "ana", true, RoomRole::Viewer),
            member("m3", "Dan", true, RoomRole::Collaborator),
        ];
        host.picks.chosen.insert("anas".into(), "Ana".into());
        host.picks.chosen.insert("dans".into(), "Dan".into());
        // No one is chosen for the other two, so they're Dan's, the host's.
        let tasks = |status: &str| json!([{"id": "anas", "status": status}, {"id": "dans", "status": status}, {"id": "unpicked", "status": status}, {"id": "informed", "status": status}]);
        host.look(&tasks("open"));
        host.look(&tasks("closed"));
        let told: Vec<_> = host
            .changes
            .latest
            .iter()
            .map(|c| (&c.id, &c.tell))
            .collect();
        assert_eq!(json!(told), json!([["anas", {"m1": "accountable"}]]));
    }

    #[test]
    fn an_informed_member_stays_informed_after_a_rename_but_their_namesake_doesnt() {
        let mut host = Host::informing_ana(&[]);
        host.picks.lists.insert(
            "t".into(),
            Lists {
                informed: vec![Entry::Person {
                    id: "m1".into(),
                    name: "Ana".into(),
                }],
                ..Default::default()
            },
        );
        host.look(&json!([{"id": "t", "status": "open"}]));
        host.members[0].name = "Anika".into();
        host.members
            .push(member("m2", "Anika", true, RoomRole::Viewer));
        host.members
            .push(member("m3", "Ana", true, RoomRole::Viewer));
        host.look(&json!([{"id": "t", "status": "closed"}]));
        assert_eq!(
            json!(host.changes.latest[0].tell),
            json!({"m1": "informed"})
        );
    }

    #[test]
    fn a_task_filed_from_someones_chat_message_concerns_them() {
        let mut host = Host::informing_ana(&[]);
        host.members[0].role = RoomRole::Collaborator;
        let sent = |id: &str, author| Event::Sent {
            source: None,
            id: id.into(),
            at: 1,
            text: "Make it blue.".into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author,
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        let steer = Event::Steered {
            id: "01STEER".into(),
            at: 2,
            text: "Make it red.".into(),
            to: "P".into(),
            label: "fern".into(),
            cook: "fern".into(),
            entered: true,
            author: Author::guest("m1", "Ana"),
        };
        // A message recorded without an author is the host's.
        host.events = vec![
            sent("01DAN", Author::default()),
            sent("01ANA", Author::guest("m1", "Ana")),
            steer,
        ];
        let tasks = |status: &str| {
            json!([
                {"id": "hers", "status": status, "created_by": "fern", "description": "From msg-01ANA."},
                {"id": "steered", "status": status, "created_by": "fern", "description": "From msg-01STEER."},
                {"id": "dans", "status": status, "created_by": "fern", "description": "From msg-01DAN, then msg-01ANA."},
            ])
        };
        host.look(&tasks("open"));
        let hers = [("hers", State::Done), ("steered", State::Done)];
        assert_eq!(host.look(&tasks("closed")), hers);
    }

    #[test]
    fn someone_whose_ask_was_added_to_a_task_as_a_comment_hears_when_it_is_done() {
        let mut host = Host::informing_ana(&[]);
        host.members
            .push(member("m2", "Bo", true, RoomRole::Collaborator));
        let sent = |id: &str, author| Event::Sent {
            source: None,
            id: id.into(),
            at: 1,
            text: "Make it blue.".into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author,
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        host.events = vec![
            sent("01DAN", Author::default()),
            sent("01ANA", Author::guest("m1", "Ana")),
            sent("01BO", Author::guest("m2", "Bo")),
        ];
        // Ana's ask went on Dan's task as a comment; a status note that names Bo's message is
        // no ask of his.
        host.comments.insert(
            "dans".into(),
            vec![
                "Ana asked for this too: msg-01ANA".into(),
                "Log: answered msg-01BO in the thread".into(),
                "Unblock: approve merging the fix msg-01BO asked about".into(),
            ],
        );
        let tasks = |status: &str| json!([{"id": "dans", "status": status, "created_by": "fern", "description": "From msg-01DAN."}]);
        host.look(&tasks("open"));
        assert_eq!(host.look(&tasks("closed")), [("dans", State::Done)]);
        assert_eq!(json!(host.changes.latest[0].tell), json!({"m1": "asked"}));
        // Still so at the next look, when nothing is read again.
        host.comments.clear();
        host.look(&tasks("closed"));
        assert_eq!(json!(host.changes.latest[0].tell), json!({"m1": "asked"}));
    }

    #[test]
    fn an_ask_read_from_the_projects_server_is_cited_by_its_whole_id() {
        let web = "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f";
        let cy = format!("Cy, from the web app: msg-{web}.");
        let said = [
            "Ana asked for this too: msg-s-01ANA",
            "And Bo: msg-01BO",
            &cy,
        ];
        assert_eq!(asked_in(said), ["s-01ANA", "01BO", web]);
    }

    #[test]
    fn a_task_whose_comments_cant_be_read_is_noted_once_they_can() {
        let mut host = Host::informing_ana(&[]);
        host.events = vec![Event::Sent {
            source: None,
            id: "01ANA".into(),
            at: 1,
            text: "Make it blue.".into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author: Author::guest("m1", "Ana"),
            ticket: None,
            group_id: None,
            unwatched: false,
        }];
        host.comments
            .insert("t".into(), vec!["Ana asked for this too: msg-01ANA".into()]);
        let tasks = |status: &str| json!([{"id": "t", "status": status, "created_by": "fern"}]);
        host.look(&tasks("open"));
        host.unreadable.push("t".into());
        assert_eq!(host.look(&tasks("closed")), []);
        host.unreadable.clear();
        assert_eq!(host.look(&tasks("closed")), [("t", State::Done)]);
        assert_eq!(json!(host.changes.latest[0].tell), json!({"m1": "asked"}));
    }

    #[test]
    fn a_task_whose_comments_never_read_is_noted_without_them_and_goes_last_meanwhile() {
        let mut host = Host::informing_ana(&["t", "u", "v"]);
        let tasks = |t: &str, v: &str| json!([{"id": "t", "status": t}, {"id": "u", "status": t}, {"id": "v", "status": v}]);
        let due = |host: &Host, t: &str, v: &str| {
            let beads: Vec<Bead> = Vec::deserialize(&tasks(t, v)).unwrap();
            host.changes.due(&beads)
        };
        host.look(&tasks("open", "open"));
        host.unreadable.push("t".into());
        assert_eq!(host.look(&tasks("closed", "open")), [("u", State::Done)]);
        // Tried once already, it is read after one that just changed.
        assert_eq!(due(&host, "closed", "closed"), ["v", "t"]);
        host.look(&tasks("closed", "open"));
        // Ana, Informed of it, still hears of it once it has been tried enough.
        let noted = host.look(&tasks("closed", "open"));
        assert_eq!(noted, [("u", State::Done), ("t", State::Done)]);
        assert!(due(&host, "closed", "open").is_empty());
    }

    #[test]
    fn tasks_a_look_had_no_time_to_read_wait_for_a_later_one_however_many() {
        let mut host = Host::informing_ana(&[]);
        host.per_look = 1;
        host.events = vec![Event::Sent {
            source: None,
            id: "01ANA".into(),
            at: 1,
            text: "Make it blue.".into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author: Author::guest("m1", "Ana"),
            ticket: None,
            group_id: None,
            unwatched: false,
        }];
        let ids = ["a", "b", "c", "d"];
        for id in ids {
            host.comments
                .insert(id.into(), vec!["Ana asked for this too: msg-01ANA".into()]);
        }
        let tasks = |status: &str| json!(ids.map(|id| json!({"id": id, "status": status})));
        host.look(&tasks("open"));
        for _ in ids {
            host.look(&tasks("closed"));
        }
        let told: Vec<_> = host
            .changes
            .latest
            .iter()
            .map(|c| (c.id.as_str(), json!(c.tell)))
            .collect();
        assert_eq!(told, ids.map(|id| (id, json!({"m1": "asked"}))));
    }

    #[test]
    fn a_change_goes_out_with_its_tasks_title_and_people_as_they_are_now() {
        let mut host = Host::informing_ana(&["t"]);
        host.members
            .push(member("m2", "Ben", true, RoomRole::Collaborator));
        host.look(&json!([{"id": "t", "title": "Ship it"}]));
        host.look(&json!([{"id": "t", "title": "Ship it", "status": "blocked"}]));
        host.picks.lists.clear();
        host.picks.chosen.insert("t".into(), "Ben".into());
        host.look(&json!([{"id": "t", "title": "Ship it on Friday", "status": "blocked"}]));
        assert_eq!(
            json!(host.changes.latest),
            json!([{"at": 3_000, "id": "t", "title": "Ship it on Friday", "to": "blocked", "tell": {"m2": "accountable"}}])
        );
    }

    #[test]
    fn a_change_that_concerns_no_member_isnt_kept() {
        let mut host = Host::informing_ana(&["hers"]);
        let tasks = |status: &str| json!([{"id": "hers", "status": status}, {"id": "dans", "status": status}]);
        host.look(&tasks("open"));
        assert_eq!(host.look(&tasks("closed")), [("hers", State::Done)]);
        host.picks.lists.clear();
        assert_eq!(host.look(&tasks("closed")), []);
    }

    #[test]
    fn a_change_is_kept_only_while_it_holds() {
        let mut host = Host::informing_ana(&["t"]);
        let t = |status: &str| json!([{"id": "t", "status": status}]);
        host.look(&t("open"));
        assert_eq!(host.look(&t("blocked")), [("t", State::Blocked)]);
        assert_eq!(host.look(&t("blocked")), [("t", State::Blocked)]);
        assert_eq!(host.look(&t("in_progress")), []);
        host.look(&t("blocked"));
        assert_eq!(host.look(&t("closed")), [("t", State::Done)]);
        assert_eq!(host.look(&t("closed")), [("t", State::Done)]);
        assert_eq!(host.look(&json!([])), []);
    }

    #[test]
    fn each_change_is_later_than_the_last_and_the_oldest_go_first() {
        let ids: Vec<_> = (0..KEPT + 5).map(|i| format!("t{i}")).collect();
        let mut host = Host::informing_ana(&ids.iter().map(String::as_str).collect::<Vec<_>>());
        let all = |status: &str| -> serde_json::Value {
            ids.iter()
                .map(|id| json!({"id": id, "status": status}))
                .collect()
        };
        host.look(&all("open"));
        assert_eq!(host.look(&all("closed")).len(), KEPT);
        let latest = &host.changes.latest;
        assert_eq!(latest[0].id, "t5");
        assert!(latest.windows(2).all(|w| w[0].at < w[1].at));
    }

    #[test]
    fn a_change_is_later_than_one_that_no_longer_holds_even_after_the_clock_went_back() {
        let mut host = Host::informing_ana(&["t"]);
        let t = |status: &str| json!([{"id": "t", "status": status}]);
        host.look(&t("open"));
        host.look(&t("blocked"));
        let told = host.changes.latest[0].at;
        assert_eq!(host.look(&t("open")), []);
        host.now = 0;
        host.look(&t("closed"));
        assert_eq!(host.changes.latest[0].at, told + 1);
    }

    /// Ana and Ben are members; nothing is on any list yet.
    fn ana_and_ben() -> Host {
        let mut host = Host::informing_ana(&[]);
        host.members
            .push(member("m2", "Ben", true, RoomRole::Collaborator));
        host
    }

    fn put(host: &mut Host, task: &str, consulted: &[&str], informed: &[&str]) {
        let lists = Lists {
            consulted: consulted.iter().map(|n| Entry::from(*n)).collect(),
            informed: informed.iter().map(|n| Entry::from(*n)).collect(),
        };
        host.picks.lists.insert(task.into(), lists);
    }

    #[test]
    fn someone_put_on_a_tasks_consulted_or_informed_list_is_told_who_put_them_there() {
        let mut host = ana_and_ben();
        let tasks = json!([{"id": "t", "title": "Ship it"}, {"id": "e", "title": "Launch", "issue_type": "epic"}]);
        host.look(&tasks);
        put(&mut host, "t", &["Ana"], &["Ben", "Dan", "fern"]);
        put(&mut host, "e", &[], &["Ana"]);
        host.look(&tasks);
        assert_eq!(
            json!(host.changes.added),
            json!([
                {"at": 3_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m1"]},
                {"at": 3_001, "id": "t", "title": "Ship it", "list": "informed", "by": "Dan", "to": ["m2"]},
                {"at": 3_002, "id": "e", "title": "Launch", "epic": true, "list": "informed", "by": "Dan", "to": ["m1"]},
            ])
        );
        // Told once: the same lists again add no one.
        host.look(&tasks);
        assert_eq!(host.changes.added.len(), 3);
    }

    #[test]
    fn only_whoever_is_new_to_a_list_is_told() {
        let mut host = ana_and_ben();
        let tasks = json!([{"id": "t", "title": "Ship it"}]);
        put(&mut host, "t", &["Ana"], &[]);
        host.look(&tasks);
        put(&mut host, "t", &["Ana", "Ben"], &["Ana"]);
        host.look(&tasks);
        assert_eq!(
            json!(host.changes.added),
            json!([
                {"at": 3_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m2"]},
                {"at": 3_001, "id": "t", "title": "Ship it", "list": "informed", "by": "Dan", "to": ["m1"]},
            ])
        );
    }

    #[test]
    fn those_on_a_list_before_the_first_look_arent_told_as_if_just_put_there() {
        // A room saved by a Yoke from before these were noted starts with no record of the lists.
        let mut host = ana_and_ben();
        put(&mut host, "t", &["Ana"], &["Ben"]);
        host.changes = serde_json::from_value(json!({"latest": [], "was": {}, "at": 0})).unwrap();
        host.look(&json!([{"id": "t", "title": "Ship it"}]));
        assert_eq!(json!(host.changes.added), json!([]));
    }

    #[test]
    fn someone_taken_off_the_list_isnt_told_and_is_told_again_when_put_back() {
        let mut host = ana_and_ben();
        let tasks = json!([{"id": "t", "title": "Ship it"}]);
        host.look(&tasks);
        put(&mut host, "t", &["Ana", "Ben"], &[]);
        host.look(&tasks);
        put(&mut host, "t", &["Ben"], &[]);
        host.look(&json!([{"id": "t", "title": "Ship it today"}]));
        assert_eq!(
            json!(host.changes.added),
            json!([{"at": 3_000, "id": "t", "title": "Ship it today", "list": "consulted", "by": "Dan", "to": ["m2"]}])
        );
        put(&mut host, "t", &["Ben", "Ana"], &[]);
        host.look(&tasks);
        assert_eq!(
            json!(host.changes.added[1]),
            json!({"at": 5_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m1"]})
        );
        // A task gone, its lists with it, takes its news with it.
        host.picks.lists.clear();
        host.look(&json!([]));
        assert_eq!(json!(host.changes.added), json!([]));
    }

    #[test]
    fn a_task_missing_from_one_look_isnt_news_to_those_on_its_lists_when_it_is_back() {
        let mut host = ana_and_ben();
        let tasks = json!([{"id": "t", "title": "Ship it"}]);
        host.look(&tasks);
        put(&mut host, "t", &["Ana"], &[]);
        host.look(&tasks);
        let told = json!([{"at": 3_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m1"]}]);
        assert_eq!(json!(host.changes.added), told);
        // Not yet fetched by Ana's Yoke, the news waits out the look that missed its task.
        host.look(&json!([]));
        assert_eq!(json!(host.changes.added), told);
        host.look(&tasks);
        assert_eq!(json!(host.changes.added), told, "not new on its return");
        // Ben, put on while it was missing, is told when it's back.
        host.look(&json!([]));
        put(&mut host, "t", &["Ana", "Ben"], &[]);
        host.look(&tasks);
        assert_eq!(
            json!(host.changes.added[1]),
            json!({"at": 7_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m2"]})
        );
    }

    #[test]
    fn a_member_not_yet_let_in_isnt_told_until_they_are() {
        let mut host = ana_and_ben();
        host.members[1].admitted = false;
        let tasks = json!([{"id": "t", "title": "Ship it"}]);
        host.look(&tasks);
        put(&mut host, "t", &["Ben"], &[]);
        host.look(&tasks);
        assert_eq!(json!(host.changes.added), json!([]));
        host.members[1].admitted = true;
        host.look(&tasks);
        assert_eq!(
            json!(host.changes.added),
            json!([{"at": 4_000, "id": "t", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m2"]}])
        );
    }

    #[test]
    fn being_put_on_a_list_is_later_than_any_change_and_the_oldest_go_first() {
        let mut host = ana_and_ben();
        let ids: Vec<_> = (0..KEPT + 2).map(|i| format!("t{i}")).collect();
        let tasks = json!(ids.iter().map(|id| json!({"id": id})).collect::<Vec<_>>());
        host.look(&tasks);
        for id in &ids {
            put(&mut host, id, &["Ana"], &[]);
        }
        host.look(&tasks);
        let added = &host.changes.added;
        assert_eq!(added.len(), KEPT);
        assert_eq!((added[0].id.as_str(), added[0].at), ("t2", 3_002));
        assert_eq!(added[KEPT - 1].at, 3_021);
    }
}
