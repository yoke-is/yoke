//! Chat for a project that moved to its server. The server is the one writer of its chat, so this
//! Mac posts the thread's messages there (the host's own, its agents' replies and what the
//! Concierge posts unasked) and reads back
//! what everyone else said, by event number from where it last stopped, so what was said while it
//! was away is read once it is back. The room carries none of it (`room::Sous::on_server`).
//! What the host asks one of its agents goes as a request, which this Mac takes at once, since the
//! agent already has it, and which ends with the agent's final reply or the host's cancel.
//! A message the host deletes is deleted on the server too, once the server has answered its post,
//! so the delete can't get there first; one its writer deletes there goes from the thread here.
//! That doesn't stop an agent here already at work on it, though its request there ends: what it
//! answers to a deleted message isn't posted.
//! Where each project stands is kept in `project-chat/<project>.json`.
//!
//! A message read from the server goes into the thread under its own id with [`FROM_SERVER`] in
//! front, so it is never mistaken for one this Mac sent: no agent here was given it, so nothing
//! waits for one to pick it up (`OpenIndex`), and it is never posted back.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::channels;
use crate::chat::deleted::{answer_line, edited_post, edited_reply, QUOTE_END, QUOTE_START};
use crate::chat::{Author, Event, Role, Threads};
use crate::project_tasks::{self, Refusal, Server};
use crate::store::{read_json, write_json, Project};

/// How often a moved project's chat is brought up to date both ways.
pub const EVERY: Duration = Duration::from_secs(5);

/// The longest wait before posting is tried again after a failure that can pass.
const LONGEST_WAIT: Duration = Duration::from_secs(5 * 60);
/// Failures in a row after which the host is told messages aren't reaching the server: the
/// first whose wait is [`LONGEST_WAIT`].
const TELL_AFTER: u32 = 7;

/// What a message read from the server has in front of its id in the thread.
pub const FROM_SERVER: &str = "s-";

const DIR: &str = "project-chat";

/// Where a moved project's chat stands against its server.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Place {
    /// The newest server event read: the next read asks from here.
    pub seq: u64,
    /// The room whose log `seq` counts in. A place kept for another room starts over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    /// How many of the thread's events have been looked at for posting.
    pub posted: usize,
    /// How many events the thread held when the project was first seen moved: none of them, nor
    /// an answer to one, goes to the server.
    #[serde(default)]
    pub start: usize,
    /// Messages set aside, by thread id, with why: the server refused them for a reason that
    /// would hold again. The host is told of each in the thread.
    #[serde(default)]
    pub not_posted: Vec<(String, String)>,
    /// Messages read from the server in a channel this Mac doesn't have, so the thread can't show
    /// them where they were said, by server id.
    #[serde(default)]
    pub not_shown: Vec<String>,
    /// Failed tries in a row to post, each answered with a longer wait.
    #[serde(default)]
    pub retries: u32,
    /// When posting is tried again, in ms since the epoch.
    #[serde(default)]
    pub retry_at: u64,
    /// Whose agent each request read from the server was sent to (its `to.member`), by server
    /// id: only that member's answer is taken as the agent's.
    #[serde(default)]
    pub asked_of: BTreeMap<String, String>,
    /// Each message being posted, kept before it is asked, and whether the server answered. One
    /// it didn't answer may be there, or still get there.
    #[serde(default)]
    pub tried: BTreeMap<String, bool>,
    /// The send each message to several agents went to the server as, so it stays one there.
    #[serde(default)]
    pub went_as: BTreeMap<String, String>,
    /// The deleted messages done with: gone from the server, never there, or the host was told
    /// they may still be there. One to several agents is its first send, and a reviewer's edit of
    /// what was deleted is the id it went to the server under.
    #[serde(default)]
    pub deleted: BTreeSet<String>,
    /// The host's messages, by thread id, that may be on the server of a room the project has left:
    /// deleting one here can't reach it, and the host is told so. One to several agents is its first
    /// send.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub left_behind: BTreeSet<String>,
    /// Deleted messages the host was told may still be on the server, while Yoke keeps trying.
    #[serde(default)]
    pub delete_told: Vec<String>,
    /// Random, and never sent: what [`reply_id`] mixes in, so no one else can tell the id an
    /// answer will go under and use it first. The same for as long as the project is on its server.
    #[serde(default)]
    pub secret: String,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join(DIR).join(format!("{project}.json"))
}

pub fn read(dir: &Path, project: &str) -> crate::bridge::Result<Place> {
    Ok(read_json(&path(dir, project))?.unwrap_or_default())
}

fn save(dir: &Path, project: &str, place: &Place) -> Result<(), String> {
    write_json(&path(dir, project), place).map_err(|e| e.to_string())
}

/// Whether `project`'s chat has been brought up to date with its server at least once, so its
/// thread can hold messages read from there.
pub fn synced(dir: &Path, project: &str) -> bool {
    path(dir, project).is_file()
}

/// Whether thread event id `id` names a message read from the server.
pub fn from_server(id: &str) -> bool {
    id.starts_with(FROM_SERVER)
}

/// One pass over `project`'s chat against `server`: post what the thread has that the server
/// hasn't, then read what the server has that the thread hasn't. Stops between messages once
/// `running` says so, and the next pass goes on from there.
pub fn sync(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
) -> Result<Place, String> {
    let saved: Option<Place> = read_json(&path(dir, project)).map_err(|e| e.to_string())?;
    let room = crate::project_tasks::room_of(dir, project);
    // In a new room, the event numbers and ids of the old one mean nothing: the project is seen
    // moved afresh.
    let (saved, left) = match saved {
        Some(p) if in_another_room(&p, &room) => (None, Some(p)),
        saved => (saved, None),
    };
    let mut place = match saved {
        Some(place) => place,
        // bd is read-only from the start of a move, which can still fail: until the server says it
        // finished, the chat is this Mac's.
        None if !project_tasks::finished(server)? => return Ok(Place::default()),
        // First seen moved: what the thread held before stays on this Mac, and only what is said
        // from now on goes to the server.
        None => {
            let left_behind = match left {
                Some(mut left) => {
                    // What was deleted here and is still in the room left behind stays there.
                    post_deletes(
                        dir,
                        threads,
                        project,
                        &LeftBehind,
                        &|| true,
                        &mut left,
                        true,
                    )?;
                    let events = threads.load(project).map_err(|e| e.to_string())?;
                    still_there(project, &events, left)
                }
                None => BTreeSet::new(),
            };
            let held = threads.load(project).map_err(|e| e.to_string())?.len();
            Place {
                posted: held,
                start: held,
                left_behind,
                ..Place::default()
            }
        }
    };
    // A place saved before rooms were kept takes the room it is in now as its own.
    if room.is_some() {
        place.room = room;
    }
    if place.secret.is_empty() {
        // Kept before anything goes under it: an answer posted again must have the same id.
        let random: [u8; 32] = ring::rand::generate(&ring::rand::SystemRandom::new())
            .map_err(|_| "This Mac couldn't make a random secret.")?
            .expose();
        place.secret = hex(&random);
        save(dir, project, &place)?;
    }
    // On their own, before what is waiting to be posted: a post that keeps failing holds up
    // neither a delete nor the word that it hasn't gone through.
    let deleted = post_deletes(dir, threads, project, server, running, &mut place, false);
    let posted = post_new(dir, threads, project, server, running, &mut place);
    save(dir, project, &place)?;
    posted?;
    let heard = read_new(dir, threads, project, server, running, &mut place);
    save(dir, project, &place)?;
    heard?;
    deleted?;
    Ok(place)
}

/// What decides which of a thread's events go to the server, read once per pass.
struct Outgoing<'a> {
    /// The host's messages that go to the server: said since the move, not deleted, and once for
    /// a message to several agents.
    posts: HashSet<&'a str>,
    /// The send a message to several agents goes to the server as: its first that goes.
    posts_as: HashMap<&'a str, &'a str>,
    /// Messages the host deleted: nor is an answer to one posted.
    deleted: HashSet<&'a str>,
    /// Each send's agent and group, by id.
    sends: HashMap<&'a str, (String, Option<&'a str>)>,
    /// Those of `posts` that go as a request to one of the host's agents here. One to several
    /// agents doesn't, since a request names one, nor Yoke's setup message, which no one waits on.
    requests: HashSet<&'a str>,
    /// What the Concierge posted unasked, and what the host typed to an agent at work. Posting
    /// starts where the thread stood at the move, so those from before it aren't looked at.
    said: HashSet<&'a str>,
    /// The host's messages since the move, deleted ones too: each one's sends, by where they are
    /// in the thread.
    ours: Vec<Vec<(usize, &'a str)>>,
    /// The name the Concierge goes by, as the host's messages to it say.
    concierge: &'a str,
    /// [`Place::secret`].
    secret: &'a str,
}

impl<'a> Outgoing<'a> {
    /// For `project`'s `events`, of which the first `start` were there before the move, and the
    /// sends `went_as` says messages to several agents already went as.
    fn of(
        project: &str,
        events: &'a [Event],
        start: usize,
        went_as: &'a BTreeMap<String, String>,
        secret: &'a str,
    ) -> Outgoing<'a> {
        let deleted: HashSet<&str> = events
            .iter()
            .filter_map(|e| match e {
                Event::Cancelled {
                    id, deleted: true, ..
                } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        let mut posts = HashSet::new();
        let mut posts_as = HashMap::new();
        let mut sends = HashMap::new();
        let mut requests = HashSet::new();
        let mut said = HashSet::new();
        let mut ours: Vec<Vec<(usize, &str)>> = Vec::new();
        let mut group_at: HashMap<&str, usize> = HashMap::new();
        let mut concierge = "Concierge";
        for (i, e) in events.iter().enumerate() {
            match e {
                Event::Posted {
                    id,
                    by_concierge: true,
                    ..
                } => {
                    said.insert(id.as_str());
                }
                Event::Steered {
                    id,
                    to,
                    author,
                    entered: true,
                    ..
                } if to == project && author.role == Role::Host => {
                    said.insert(id.as_str());
                    if i >= start {
                        ours.push(vec![(i, id.as_str())]);
                    }
                }
                _ => {}
            }
            if let Event::Sent {
                id,
                to,
                cook,
                label,
                group_id,
                author,
                unwatched,
                ..
            } = e
            {
                let here = to == project && author.role == Role::Host;
                if here && cook.is_none() && !label.is_empty() {
                    concierge = label;
                }
                let group = group_id.as_deref();
                let agent = cook.clone().unwrap_or_else(|| label.clone());
                sends.entry(id.as_str()).or_insert((agent, group));
                // What only the host sees never went there, so there is nothing to post or delete.
                if i < start
                    || author.role != Role::Host
                    || from_server(id)
                    || crate::chat::private_to_host(e)
                {
                    continue;
                }
                let at = group.map_or(ours.len(), |g| *group_at.entry(g).or_insert(ours.len()));
                if at == ours.len() {
                    ours.push(Vec::new());
                }
                ours[at].push((i, id.as_str()));
                // One already there stays under its id, whichever of its sends are deleted since.
                if let Some((g, went)) = group.and_then(|g| went_as.get_key_value(g)) {
                    posts_as.insert(g.as_str(), went.as_str());
                    posts.insert(went.as_str());
                    continue;
                }
                if deleted.contains(id.as_str()) {
                    continue;
                }
                match group {
                    Some(g) if posts_as.contains_key(g) => {}
                    Some(g) => {
                        posts_as.insert(g, id.as_str());
                        posts.insert(id.as_str());
                    }
                    None => {
                        posts.insert(id.as_str());
                        if here && !unwatched {
                            requests.insert(id.as_str());
                        }
                    }
                }
            }
        }
        // Until every send of it is: then it goes from the server.
        for sends in &ours {
            if sends.iter().all(|(_, id)| deleted.contains(id)) {
                sends.iter().for_each(|(_, id)| {
                    posts.remove(id);
                });
            }
        }
        Outgoing {
            requests,
            said,
            ours,
            concierge,
            deleted,
            posts,
            posts_as,
            sends,
            secret,
        }
    }

    /// The id a thread event goes to the server under, and what it is, or none for one that
    /// stays here. The host's message goes under its own id, once for a message to several
    /// agents. An agent's reply goes under an id made from the message it answers and its place
    /// among the answers, so the same reply is posted once.
    fn post(&self, e: &Event) -> Option<(String, Value)> {
        match e {
            Event::Sent { id, text, .. } if self.posts.contains(id.as_str()) => {
                Some((id.clone(), json!({ "text": shared(text) })))
            }
            // Neither one deleted, nor a reviewer's edit of one, which says its words again.
            Event::Posted { id, text, .. }
                if self.said.contains(id.as_str()) && !post_gone(id, text, &self.deleted) =>
            {
                Some((
                    id.clone(),
                    json!({ "text": shared(text), "agent": self.concierge }),
                ))
            }
            Event::Steered { id, text, cook, .. }
                if self.said.contains(id.as_str()) && !self.deleted.contains(id.as_str()) =>
            {
                let text = format!("@{cook} {}", shared(text));
                Some((id.clone(), json!({ "text": text })))
            }
            // A reply read from the server names its server id as its file. A progress note
            // isn't an answer: only the final reply goes.
            Event::Reply {
                id,
                file,
                seq,
                text,
                is_final: true,
                ..
            } if !file.starts_with(FILE)
                && !self.deleted.contains(id.as_str())
                && !reply_gone(id, file, text, &self.deleted) =>
            {
                let (asked, group) = self.sends.get(id.as_str())?;
                let re = match group {
                    Some(g) => *self.posts_as.get(g)?,
                    None => id.as_str(),
                };
                // Only an answer to a message the server has, or is sent: one to a message from
                // before the move, or one deleted, stays here with it.
                if !self.posts.contains(re) && !from_server(re) {
                    return None;
                }
                let re = re.strip_prefix(FROM_SERVER).unwrap_or(re);
                Some((
                    reply_id(self.secret, id, file, *seq),
                    json!({ "text": shared(text), "re": re, "agent": asked }),
                ))
            }
            _ => None,
        }
    }

    /// The request thread event `e` changes, and the state it is then in: taken once it is sent,
    /// since this Mac then sees to it that its agent gets it, done on the final reply, or cancelled.
    fn change(&self, e: &'a Event) -> Option<(&'a str, &'static str)> {
        let (id, state) = match e {
            Event::Sent { id, .. } => (id, "taken"),
            Event::Reply {
                id,
                file,
                is_final: true,
                ..
            } if !file.starts_with(FILE) => (id, "done"),
            Event::Cancelled { id, .. } => (id, "cancelled"),
            _ => return None,
        };
        (self.requests.contains(id.as_str())).then_some((id.as_str(), state))
    }

    /// The id `e` goes to the server under, when it is a reviewer's edit.
    fn edit(&self, e: &Event) -> Option<String> {
        match e {
            Event::Posted { id, text, .. } => {
                (self.said.contains(id.as_str()) && edited_post(text).is_some()).then(|| id.clone())
            }
            Event::Reply {
                id,
                file,
                seq,
                text,
                is_final: true,
                ..
            } => (!file.starts_with(FILE) && edited_reply(text).is_some())
                .then(|| reply_id(self.secret, id, file, *seq)),
            _ => None,
        }
    }

    /// The id of [`Outgoing::edit`] when what `e` corrects was deleted, and whether the server has
    /// said that the edit was too.
    fn edit_of_gone(&self, e: &Event) -> Option<(String, bool)> {
        let (of_gone, gone) = match e {
            Event::Posted { id, text, .. } => (
                post_gone(id, text, &self.deleted),
                self.deleted.contains(id.as_str()),
            ),
            Event::Reply { id, file, text, .. } => (
                reply_gone(id, file, text, &self.deleted),
                deleted_answer(id, file, &self.deleted),
            ),
            _ => return None,
        };
        Some((self.edit(e).filter(|_| of_gone)?, gone))
    }

    /// What [`Place::deleted`] names the message sent at `i` by, when it was deleted here and never
    /// went to the server: `place` has posted none of its sends, nor tried to.
    fn never_went(&self, i: usize, place: &Place) -> Option<String> {
        let sends = self
            .gone()
            .find(|sends| sends.iter().any(|(at, _)| *at == i))?;
        let may_be = sends.iter().any(|(at, id)| {
            place.tried.contains_key(*id) || (*at < i && place.went_as.values().any(|w| w == id))
        });
        (!may_be).then(|| sends[0].1.to_string())
    }

    /// The host's messages deleted here, each one's sends: one to several agents once every send
    /// of it is, since the window shows it until then.
    fn gone(&self) -> impl Iterator<Item = &Vec<(usize, &'a str)>> {
        (self.ours.iter()).filter(|sends| sends.iter().all(|(_, id)| self.deleted.contains(id)))
    }
}

/// Delete the host's message `id` on the server, and end the request it may be. Whether it is gone
/// for good: false when the server won't delete it, or when its post, which got no answer unless
/// `answered`, may yet arrive.
fn delete_there(server: &dyn Server, id: &str, answered: bool) -> Result<bool, Refusal> {
    change_request(server, id, "cancelled")?;
    match server.ask("DELETE", &format!("/messages/{id}"), Some(json!({}))) {
        Ok(_) => Ok(true),
        Err(r) => match r.code.as_deref() {
            Some("no_message") => Ok(answered),
            // `not_found`: a server from before messages could be deleted.
            Some("not_yours" | "not_found") => Ok(false),
            Some(code) if lasting(code) => Ok(false),
            _ => Err(r),
        },
    }
}

/// What is to go from the server, or be said to stay there.
struct Going<'a> {
    /// What [`Place::deleted`] and [`Place::delete_told`] name it by.
    name: String,
    /// The ids it may be on the server under.
    there: Vec<String>,
    /// The thread ids of the message's sends, or an edit's id on the server.
    ids: Vec<String>,
    words: &'a Words,
}

/// What the host is told of something that may still be on the server.
struct Words {
    not_yet: &'static str,
    stays: &'static str,
    gone: &'static str,
    /// It is in a room the project has left.
    left: &'static str,
}

/// The host's messages, deleted here.
const MESSAGE: Words = Words {
    not_yet: NOT_YET_DELETED,
    stays: NOT_DELETED,
    gone: NOW_DELETED,
    left: LEFT_BEHIND,
};
/// A reviewer's edits of what was deleted on the server.
const EDIT: Words = Words {
    not_yet: EDIT_NOT_YET_DELETED,
    stays: EDIT_NOT_DELETED,
    gone: EDIT_NOW_DELETED,
    left: EDIT_LEFT_BEHIND,
};

/// Which of `project`'s messages may stay on the server of the room `left` was kept for: those that
/// may have got there and aren't done with, and those already left behind before.
fn still_there(project: &str, events: &[Event], left: Place) -> BTreeSet<String> {
    let outgoing = Outgoing::of(project, events, left.start, &left.went_as, &left.secret);
    let mut stay = left.left_behind.clone();
    for sends in &outgoing.ours {
        if !left.deleted.contains(sends[0].1) && !went_under(sends, &left).is_empty() {
            stay.insert(sends[0].1.to_string());
        }
    }
    stay
}

/// The ids a message, sent as `sends`, may be on the server of `place` under: that of the send it
/// was posted as. One not reached yet, or set aside, never got there.
fn went_under<'a>(sends: &[(usize, &'a str)], place: &Place) -> Vec<&'a str> {
    if (sends.iter()).any(|(_, id)| place.not_posted.iter().any(|(set, _)| set == id)) {
        return Vec::new();
    }
    let went = (sends.iter())
        .map(|(_, id)| *id)
        .find(|id| place.went_as.values().any(|w| w == id));
    (sends.iter())
        .filter(|(i, id)| {
            went.is_none_or(|went| went == *id)
                && (*i < place.posted || place.tried.contains_key(*id))
        })
        .map(|(_, id)| *id)
        .collect()
}

/// Tell the host of each message deleted here that may be on the server of a room the project left.
fn tell_of_left_behind(
    dir: &Path,
    threads: &Threads,
    project: &str,
    events: &[Event],
    place: &mut Place,
) -> Result<(), String> {
    if place.left_behind.is_empty() {
        return Ok(());
    }
    // From the thread's start: these were said before the move to this room.
    let (none, secret) = (BTreeMap::new(), String::new());
    let all = Outgoing::of(project, events, 0, &none, &secret);
    for sends in all.gone() {
        if (sends.iter()).any(|(_, id)| place.left_behind.contains(*id)) {
            tell(threads, project, LEFT_BEHIND)?;
            (place.left_behind).retain(|m| !sends.iter().any(|(_, id)| id == m));
            save(dir, project, place)?;
        }
    }
    Ok(())
}

/// Take each message the host deleted off the server, and each reviewer's edit of an answer or a
/// post that was deleted there, and tell the host whenever one may still be there. One that can't be
/// deleted yet doesn't hold up the others. With `left` the project has left the room `place` is for.
#[allow(clippy::too_many_arguments)]
fn post_deletes(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
    place: &mut Place,
    left: bool,
) -> Result<(), String> {
    let events = threads.load(project).map_err(|e| e.to_string())?;
    tell_of_left_behind(dir, threads, project, &events, place)?;
    let (went_as, secret) = (place.went_as.clone(), place.secret.clone());
    let outgoing = Outgoing::of(project, &events, place.start, &went_as, &secret);
    let messages = outgoing.gone().map(|sends| Going {
        name: sends[0].1.to_string(),
        there: (went_under(sends, place).into_iter())
            .map(str::to_string)
            .collect(),
        ids: sends.iter().map(|(_, id)| id.to_string()).collect(),
        words: &MESSAGE,
    });
    let edits = (events.iter().enumerate().skip(place.start))
        .filter_map(|(i, e)| outgoing.edit_of_gone(e).map(|(id, gone)| (i, id, gone)))
        .filter(|(i, id, gone)| {
            // One the server says is gone matters only to a host told that it may still be there.
            let may_be = match gone {
                true => place.delete_told.contains(id),
                false => *i < place.posted || place.tried.contains_key(id),
            };
            may_be && !place.not_posted.iter().any(|(set, _)| set == id)
        })
        .map(|(_, id, gone)| Going {
            name: id.clone(),
            there: if gone { Vec::new() } else { vec![id.clone()] },
            ids: vec![id],
            words: &EDIT,
        });
    let going: Vec<Going> = messages.chain(edits).collect();
    let mut failed: Option<Refusal> = None;
    for Going {
        name: message,
        there,
        ids,
        words,
    } in going
    {
        if place.deleted.contains(&message) {
            continue;
        }
        if !running() {
            return Ok(());
        }
        let mut gone = true;
        let mut waits = false;
        for id in there {
            // The server can't be reached: the rest wait with it.
            if failed.as_ref().is_some_and(|r| r.code.is_none()) {
                waits = true;
                break;
            }
            match delete_there(server, &id, place.tried.get(&id) != Some(&false)) {
                Ok(done) => gone &= done,
                Err(r) => {
                    failed = Some(r);
                    waits = true;
                    break;
                }
            }
        }
        let told = place.delete_told.iter().position(|t| *t == message);
        if waits {
            if told.is_none() {
                tell(threads, project, words.not_yet)?;
                place.delete_told.push(message);
                save(dir, project, place)?;
            }
            continue;
        }
        match (gone, told) {
            (false, _) => tell(
                threads,
                project,
                if left { words.left } else { words.stays },
            )?,
            (true, Some(_)) => tell(threads, project, words.gone)?,
            (true, None) => {}
        }
        done_with(place, message, &ids);
        save(dir, project, place)?;
    }
    failed.map_or(Ok(()), |r| Err(r.why))
}

/// Nothing more is to be done, or said, of what was deleted as `name` and went as one of `ids`.
fn done_with(place: &mut Place, name: String, ids: &[String]) {
    place.delete_told.retain(|t| *t != name);
    for id in ids {
        place.tried.remove(id);
    }
    place.deleted.insert(name);
}

/// Be done with each of the host's messages the server says is gone, by its id there in `said`:
/// asked again once the project is in another room, or can't be asked, it would be said to maybe
/// still be there.
fn said_gone(
    dir: &Path,
    threads: &Threads,
    project: &str,
    said: &[String],
    place: &mut Place,
) -> Result<(), String> {
    if said.is_empty() {
        return Ok(());
    }
    let events = threads.load(project).map_err(|e| e.to_string())?;
    let (went_as, secret) = (place.went_as.clone(), place.secret.clone());
    let outgoing = Outgoing::of(project, &events, place.start, &went_as, &secret);
    for sends in outgoing.gone() {
        let name = sends[0].1.to_string();
        if place.deleted.contains(&name)
            || !sends.iter().any(|(_, id)| said.iter().any(|s| s == id))
        {
            continue;
        }
        if place.delete_told.contains(&name) {
            tell(threads, project, MESSAGE.gone)?;
        }
        let ids: Vec<String> = sends.iter().map(|(_, id)| id.to_string()).collect();
        done_with(place, name, &ids);
        save(dir, project, place)?;
    }
    Ok(())
}

/// The server of a project that can't be asked now.
struct OutOfReach;

impl Server for OutOfReach {
    fn ask(&self, _: &str, _: &str, _: Option<Value>) -> Result<Value, Refusal> {
        Err(Refusal {
            code: None,
            why: "the project server can't be asked now".into(),
        })
    }
}

/// The server of a room the project has left: nothing there is this project's to delete any more.
struct LeftBehind;

impl Server for LeftBehind {
    fn ask(&self, _: &str, _: &str, _: Option<Value>) -> Result<Value, Refusal> {
        Err(Refusal {
            code: Some("not_yours".into()),
            why: "the project is in another room now".into(),
        })
    }
}

/// Whether `place` was kept for another room than the project's `room` now.
fn in_another_room(place: &Place, room: &Option<String>) -> bool {
    matches!((&place.room, room), (Some(was), Some(now)) if was != now)
}

/// Tell the host of each message deleted here that may still be on `project`'s server, when it
/// can't be asked: everything is stopped, no one is signed in, or the project's folder is away.
fn tell_of_deletes(dir: &Path, threads: &Threads, project: &str) -> Result<(), String> {
    // Before its first pass nothing of it went, and that pass is the one to say where it starts.
    if !synced(dir, project) {
        return Ok(());
    }
    let mut place = read(dir, project).map_err(|e| e.to_string())?;
    let was = place.clone();
    let left = in_another_room(&place, &crate::project_tasks::room_of(dir, project));
    let server: &dyn Server = if left { &LeftBehind } else { &OutOfReach };
    // Fails whenever one waits for the server, which is what the host is told.
    drop(post_deletes(
        dir,
        threads,
        project,
        server,
        &|| true,
        &mut place,
        left,
    ));
    if place == was {
        return Ok(());
    }
    save(dir, project, &place)
}

const NOT_DELETED: &str = "Deleted on this Mac only. The message may already be on the project \
                           server, where the project's members can see it.";
const NOT_YET_DELETED: &str = "Deleted on this Mac. Yoke couldn't delete the message on the \
                               project server yet, so the project's members may still see it \
                               there. Yoke deletes it there as soon as it can.";
const NOW_DELETED: &str = "The message you deleted is now gone from the project server too.";
const LEFT_BEHIND: &str = "The message you deleted may still be in a room the project has left, \
                           where Yoke can't delete it. If that room was deleted, the message went \
                           with it.";
const EDIT_LEFT_BEHIND: &str =
    "A message was deleted on the project server, but a reviewer's edit \
                                of it may still be in the room the project has left, where Yoke \
                                can't delete it. If that room was deleted, the edit went with it.";
const EDIT_NOT_DELETED: &str = "A message was deleted on the project server, but Yoke couldn't \
                                delete a reviewer's edit of it there. The project's members may \
                                still see the edit.";
const EDIT_NOT_YET_DELETED: &str =
    "A message was deleted on the project server, but Yoke couldn't \
                                    delete a reviewer's edit of it there yet, so the project's \
                                    members may still see the edit. Yoke deletes it as soon as it \
                                    can.";
const EDIT_NOW_DELETED: &str = "The reviewer's edit of the deleted message is now gone from the \
                                project server too.";

/// Put request `id` in `state`. One already past it stays as it is: a try whose answer was lost
/// did it, or someone settled it first.
fn change_request(server: &dyn Server, id: &str, state: &str) -> Result<(), Refusal> {
    match server.ask(
        "PATCH",
        &format!("/requests/{id}"),
        Some(json!({ "state": state })),
    ) {
        Ok(_) => Ok(()),
        Err(Refusal {
            code: Some(code), ..
        }) if code.starts_with("request_")
            || code == "no_request"
            || code == "not_yours"
            || lasting(&code) =>
        {
            Ok(())
        }
        Err(r) => Err(r),
    }
}

/// What of a message's text goes to the server, which keeps it in plain text that everyone in the
/// project can read: Yoke's markers, the paths of attached files and pictures stay on this Mac, as
/// they do from a shared item's link.
fn shared(text: &str) -> String {
    crate::item_share_snapshots::shared_text(text)
}

/// The id an agent's reply goes to the server under: made from the message it answers and its
/// place among the answers, so the same reply is posted once, under the project's `secret`, since
/// everyone in the project can read the rest and the server keeps an id for whoever used it first.
fn reply_id(secret: &str, id: &str, file: &str, seq: Option<u32>) -> String {
    let said = format!("{id}|{file}|{}", seq.map_or(-1, i64::from));
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let tag = ring::hmac::sign(&key, said.as_bytes());
    format!("r{}", hex(&tag.as_ref()[..16]))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether the server's refusal `code` would hold if the message were sent again. Any other
/// (a sign-in that lapsed, too many asks, a project not found, the server failing) may pass.
fn lasting(code: &str) -> bool {
    matches!(
        code,
        "viewer"
            | "no_channel"
            | "id_used"
            | "no_agent"
            | "agent_not_in_channel"
            | "private"
            | "body_too_large"
    ) || code.starts_with("bad_")
}

/// How long to wait before posting again after `retries` failures in a row.
fn wait_after(retries: u32) -> Duration {
    EVERY
        .saturating_mul(1 << retries.saturating_sub(1).min(16))
        .min(LONGEST_WAIT)
}

fn post_new(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
    place: &mut Place,
) -> Result<(), String> {
    if crate::chat::now_ms() < place.retry_at {
        return Ok(());
    }
    let done = post_each(dir, threads, project, server, running, place);
    if done.is_err() {
        place.retries = place.retries.saturating_add(1);
        let wait = u64::try_from(wait_after(place.retries).as_millis()).unwrap_or(u64::MAX);
        place.retry_at = crate::chat::now_ms().saturating_add(wait);
        if place.retries == TELL_AFTER {
            tell(
                threads,
                project,
                "Yoke hasn't been able to put messages on the project server for a few minutes. \
                 It keeps trying, and nothing is lost.",
            )?;
        }
    } else {
        place.retries = 0;
        place.retry_at = 0;
    }
    done
}

/// Set `id` aside for good, and tell the host.
fn set_aside(
    threads: &Threads,
    project: &str,
    place: &mut Place,
    id: String,
    why: String,
) -> Result<(), String> {
    tell(
        threads,
        project,
        &format!(
            "Yoke couldn't put a message on the project server, so no one there sees it: {why}"
        ),
    )?;
    place.not_posted.push((id, why));
    Ok(())
}

/// A line of Yoke's own in the thread, for the host alone.
fn tell(threads: &Threads, project: &str, text: &str) -> Result<(), String> {
    let line = Event::Sent {
        id: crate::store::new_id(),
        at: crate::chat::now_ms(),
        text: text.to_string(),
        to: project.to_string(),
        label: String::new(),
        cook: None,
        context: None,
        author: Author {
            role: Role::Notice,
            name: "Yoke".into(),
            ..Author::default()
        },
        ticket: None,
        group_id: None,
        unwatched: true,
    };
    threads
        .add_from_server(project, &[line])
        .map_err(|e| e.to_string())
}

/// How many of `events` are deletes.
fn deletes(events: &[Event]) -> usize {
    (events.iter())
        .filter(|e| matches!(e, Event::Cancelled { deleted: true, .. }))
        .count()
}

fn post_each(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
    place: &mut Place,
) -> Result<(), String> {
    let events = threads.load(project).map_err(|e| e.to_string())?;
    let (went_as, secret) = (place.went_as.clone(), place.secret.clone());
    let outgoing = Outgoing::of(project, &events, place.start, &went_as, &secret);
    let from = place.posted.min(events.len());
    let view = channels::view(dir, project).map_err(|e| e.to_string())?;
    let mut on_server: Option<BTreeMap<String, String>> = None;
    let mut host: Option<String> = None;
    // The channels from before the move go first, whether or not anything was said in them.
    if !(channels::not_on_server(dir, project).map_err(|e| e.to_string())?).is_empty() {
        on_server = match channels_there(dir, project, server, running) {
            Err(_) if !running() => return Ok(()),
            there => Some(there?),
        };
    }
    for (i, e) in events.iter().enumerate().skip(from) {
        if !running() {
            return Ok(());
        }
        let mut posted = None;
        // An answer to a message set aside stays here with it.
        let goes = outgoing.post(e).filter(|(_, body)| {
            let re = body["re"].as_str().unwrap_or_default();
            re.is_empty() || !place.not_posted.iter().any(|(set, _)| set == re)
        });
        // An edit held back, for whatever reason, never gets there, unless an earlier try did.
        if let Some(id) = outgoing.edit(e).filter(|_| goes.is_none()) {
            if !place.tried.contains_key(&id) {
                place.deleted.insert(id);
            }
        }
        // Nor does a message deleted since this pass looked for deletes.
        if let Some(name) = outgoing.never_went(i, place) {
            place.deleted.insert(name);
        }
        if let Some((id, mut body)) = goes {
            let mut channel = channels::GENERAL;
            if let Some(here) = channels::added_of(&view, e) {
                let there = match &on_server {
                    Some(there) => there,
                    None => match channels_there(dir, project, server, running) {
                        Err(_) if !running() => return Ok(()),
                        there => on_server.insert(there?),
                    },
                };
                let Some(id_there) = there.get(&here.id) else {
                    set_aside(threads, project, place, id, refused("no_channel"))?;
                    place.posted = i + 1;
                    continue;
                };
                channel = id_there;
            }
            if let (Event::Sent { id, .. }, Some((agent, _))) = (e, outgoing.sends.get(&*id)) {
                if outgoing.requests.contains(id.as_str()) {
                    let host = match &host {
                        Some(h) => h,
                        None => host.insert(members(server)?.host),
                    };
                    body["to"] = json!({ "member": host, "agent": agent });
                }
            }
            // Something was deleted since the thread was read, maybe this: the next pass reads it
            // again, and knows what still goes.
            if deletes(&threads.load(project).map_err(|e| e.to_string())?) != deletes(&events) {
                return Ok(());
            }
            body["id"] = json!(id);
            body["channel"] = json!(channel);
            // Kept first, so a message whose answer never comes, or that the app quit after, is
            // known to have been sent when it is deleted.
            let before = place.tried.get(&id).copied();
            place.tried.insert(id.clone(), false);
            if let Event::Sent {
                group_id: Some(g), ..
            } = e
            {
                place.went_as.insert(g.clone(), id.clone());
            }
            save(dir, project, place)?;
            match server.ask("POST", "/messages", Some(body)) {
                Ok(_) => {
                    place.tried.insert(id.clone(), true);
                }
                // Refused for a reason that would hold: sent again it would be refused again.
                Err(Refusal {
                    code: Some(code), ..
                }) if lasting(&code) => {
                    set_aside(threads, project, place, id.clone(), refused(&code))?;
                }
                // Not asked, or refused for now: it goes again, under the same id, after a wait.
                Err(r) => {
                    // Refused, it isn't there, unless an earlier try got no answer.
                    if r.code.is_some() && before.is_none() {
                        place.tried.remove(&id);
                    }
                    return Err(r.why);
                }
            }
            posted = Some(id);
        }
        if let Some((id, state)) = outgoing.change(e) {
            if !place.not_posted.iter().any(|(set, _)| set == id) {
                change_request(server, id, state)?;
            }
        }
        place.posted = i + 1;
        if let Some(id) = posted {
            place.tried.remove(&id);
        }
    }
    Ok(())
}

/// Each channel's id on the server, by its id here, once this Mac's channels are the server's.
fn channels_there(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
) -> Result<BTreeMap<String, String>, String> {
    crate::project_channels::refresh(dir, project, server, running)?;
    channels::on_server(dir, project).map_err(|e| e.to_string())
}

fn refused(code: &str) -> String {
    match code {
        "viewer" => "Viewers can't write in this project.".into(),
        "no_channel" => "Its channel isn't on the project server.".into(),
        "id_used" => "Someone else's message has its id.".into(),
        "agent_not_in_channel" => "The agent it's for isn't in that channel any more.".into(),
        _ => format!("The project server refused it ({code})."),
    }
}

fn read_new(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
    place: &mut Place,
) -> Result<(), String> {
    let mut names: Option<Members> = None;
    while running() {
        let page = server
            .ask("GET", &format!("/events?since={}", place.seq), None)
            .map_err(String::from)?;
        let events = threads.load(project).map_err(|e| e.to_string())?;
        // What this Mac wrote, posted or not (one deleted since may already be there), and what
        // it read before: neither goes into the thread again.
        let mut known: BTreeSet<String> = events
            .iter()
            .filter_map(|e| match e {
                Event::Sent { id, .. } if from_server(id) => Some(id[FROM_SERVER.len()..].into()),
                Event::Sent { id, author, .. } if author.role == Role::Host => Some(id.clone()),
                Event::Posted { id, .. } | Event::Steered { id, .. } => Some(id.clone()),
                Event::Reply { file, .. } if file.starts_with(FILE) => {
                    Some(file[FILE.len()..].to_string())
                }
                Event::Reply { id, file, seq, .. } => Some(reply_id(&place.secret, id, file, *seq)),
                _ => None,
            })
            .collect();
        // Someone taken out of the project leaves its channels too, and only `member` says so.
        let changed = |ev: &Value| {
            matches!(
                ev["kind"].as_str(),
                Some("channel" | "channel_left" | "member")
            )
        };
        if (page["events"].as_array().into_iter().flatten()).any(changed) {
            match crate::project_channels::refresh(dir, project, server, running) {
                Err(_) if !running() => break,
                done => done?,
            }
        }
        let there = channels::on_server(dir, project).map_err(|e| e.to_string())?;
        let mut placed = channels::view(dir, project)
            .map_err(|e| e.to_string())?
            .placed;
        let mut new = Vec::new();
        let mut said = Vec::new();
        for ev in page["events"].as_array().into_iter().flatten() {
            if ev["kind"] == "message_deleted" {
                let names = match &names {
                    Some(n) => n,
                    None => names.insert(members(server)?),
                };
                if ev["by"] == names.host.as_str() {
                    said.extend(ev["data"]["id"].as_str().map(str::to_string));
                }
                new.extend(deleted_here(
                    &events,
                    ev,
                    &names.host,
                    &place.asked_of,
                    &place.secret,
                ));
                continue;
            }
            if ev["kind"] != "message" {
                continue;
            }
            let id = ev["data"]["id"].as_str().unwrap_or_default().to_string();
            if id.is_empty() || !known.insert(id.clone()) {
                continue;
            }
            let channel = match ev["ref"].as_str().unwrap_or(channels::GENERAL) {
                channels::GENERAL => channels::GENERAL,
                said_in => match there.iter().find(|(_, id)| *id == said_in) {
                    Some((here, _)) => here,
                    None => {
                        place.not_shown.push(id);
                        continue;
                    }
                },
            };
            let by = ev["by"].as_str().unwrap_or_default();
            if by.is_empty() {
                continue;
            }
            let names = match &names {
                Some(n) => n,
                None => names.insert(members(server)?),
            };
            if let Some(member) = ev["data"]["to"]["member"].as_str() {
                place.asked_of.insert(id.clone(), member.to_string());
            }
            let e = {
                let with = |m: &str| placed.get(m).map_or(channels::GENERAL, |c| c) == channel;
                incoming(
                    project,
                    ev,
                    &id,
                    by,
                    names,
                    &place.asked_of,
                    &with,
                    &place.secret,
                    &events,
                    &new,
                )
            };
            if channel != channels::GENERAL {
                let message = channels::message_of(&e).unwrap_or_default().to_string();
                channels::place(dir, project, &message, channel).map_err(|e| e.to_string())?;
                placed.insert(message, channel.to_string());
            }
            new.push(e);
        }
        threads
            .add_from_server(project, &new)
            .map_err(|e| e.to_string())?;
        said_gone(dir, threads, project, &said, place)?;
        if let Some(seq) = page["seq"].as_u64() {
            place.seq = place.seq.max(seq);
        }
        save(dir, project, place)?;
        if page["more"] != true {
            break;
        }
    }
    Ok(())
}

/// What a reply read from the server names as its file: the server's id for it.
const FILE: &str = "server:";

/// The lines that take what `ev` says was deleted on the server out of `thread`: one for each send
/// of a message to several agents, which is one there. None when it isn't in the thread, already
/// went, or isn't by whoever deleted theirs: another message can have the same id there as one that
/// is only here. An answer's line names it as [`deleted_answer`] reads it.
fn deleted_here(
    thread: &[Event],
    ev: &Value,
    host: &str,
    asked_of: &BTreeMap<String, String>,
    secret: &str,
) -> Vec<Event> {
    let (Some(id), Some(by)) = (ev["data"]["id"].as_str(), ev["by"].as_str()) else {
        return Vec::new();
    };
    if id.is_empty() || by.is_empty() {
        return Vec::new();
    }
    let there = format!("{FROM_SERVER}{id}");
    let mine = by == host;
    let gone = thread.iter().find_map(|e| match e {
        // By a person, or by an agent of theirs (`incoming`).
        Event::Sent {
            id: here, author, ..
        } if *here == there && author.id.split('/').next() == Some(by) => Some(vec![here.clone()]),
        Event::Sent {
            id: here,
            author,
            group_id,
            ..
        } if here == id && author.role == Role::Host && mine => {
            let sends = thread.iter().filter_map(|e| match e {
                Event::Sent {
                    id, group_id: g, ..
                } if id == here || (g.is_some() && g == group_id) => Some(id.clone()),
                _ => None,
            });
            Some(sends.collect())
        }
        Event::Posted { id: here, .. } | Event::Steered { id: here, .. } if here == id && mine => {
            Some(vec![here.clone()])
        }
        Event::Reply {
            id: re, file, seq, ..
        } => {
            let theirs = file.strip_prefix(FILE);
            let is_it = theirs.map_or_else(|| reply_id(secret, re, file, *seq) == id, |f| f == id);
            let whose = match re.strip_prefix(FROM_SERVER) {
                Some(re) if theirs.is_some() => asked_of.get(re).map(String::as_str),
                _ => Some(host),
            };
            (is_it && whose == Some(by)).then(|| vec![answer_line(re, file)])
        }
        _ => None,
    });
    let went = |gone: &str| {
        (thread.iter())
            .any(|e| matches!(e, Event::Cancelled { id, deleted: true, .. } if id == gone))
    };
    (gone.unwrap_or_default().into_iter())
        .filter(|id| !went(id))
        .map(|id| Event::Cancelled {
            id,
            at: ev["at"].as_u64().unwrap_or_default(),
            deleted: true,
        })
        .collect()
}

/// Whether the reply to `message` in `file` was deleted on the server: `deleted` holds the ids the
/// thread's delete lines name.
pub(crate) fn deleted_answer(message: &str, file: &str, deleted: &HashSet<&str>) -> bool {
    deleted.contains(answer_line(message, file).as_str())
}

/// Whether the chat no longer shows the reply to `message` in `file`, which says `text`: it was
/// deleted, or is a reviewer's edit of one that was.
pub(crate) fn reply_gone(message: &str, file: &str, text: &str, deleted: &HashSet<&str>) -> bool {
    deleted_answer(message, file, deleted)
        || edited_reply(text).is_some_and(|of| deleted_answer(message, of, deleted))
}

/// Whether the chat no longer shows posted message `id`, which says `text`, as [`reply_gone`].
pub(crate) fn post_gone(id: &str, text: &str, deleted: &HashSet<&str>) -> bool {
    deleted.contains(id) || edited_post(text).is_some_and(|of| deleted.contains(of))
}

/// A message read from the server as the thread shows it. An agent's answer to the message it was
/// asked goes under that message, as the web app shows it, when whoever wrote it owns that agent:
/// the host for a message from this Mac, the member a request went to for one from the server.
/// Anything else is its writer's own, under their name, and so is an answer said in another channel
/// than the message (`in_its_channel` says which aren't): each stays where its own readers are.
#[allow(clippy::too_many_arguments)]
fn incoming(
    project: &str,
    ev: &Value,
    id: &str,
    by: &str,
    names: &Members,
    asked_of: &BTreeMap<String, String>,
    in_its_channel: &dyn Fn(&str) -> bool,
    secret: &str,
    thread: &[Event],
    new: &[Event],
) -> Event {
    let data = &ev["data"];
    let at = ev["at"].as_u64().unwrap_or_default();
    let mut text = data["text"].as_str().unwrap_or_default().to_string();
    let agent = ev["agent"].as_str();
    if let (Some(agent), Some(re)) = (agent, data["re"].as_str()) {
        let asked = thread.iter().chain(new).find_map(|e| match e {
            Event::Sent {
                id, cook, label, ..
            } if *id == re || *id == format!("{FROM_SERVER}{re}") => {
                Some((id.clone(), cook.clone().unwrap_or_else(|| label.clone())))
            }
            _ => None,
        });
        let owns = |message: &str| match from_server(message) {
            true => asked_of.get(re).is_some_and(|m| m == by),
            false => names.host == by,
        };
        if let Some((message, _)) =
            asked.filter(|(m, who)| who == agent && owns(m) && in_its_channel(m))
        {
            return Event::Reply {
                id: message,
                at,
                file: format!("{FILE}{id}"),
                seq: None,
                is_final: true,
                text,
                from: None,
            };
        }
    }
    // A person's reply names what it answers; the words quoted are this Mac's own copy of it.
    let context = (data["re"].as_str().filter(|_| agent.is_none())).and_then(|re| {
        let said: Vec<&Event> = thread.iter().chain(new).collect();
        let about = about_image(&text).map(|(image, words)| (image, words.to_string()));
        let quote = quoting(
            &said,
            re,
            about.as_ref().map(|a| a.0),
            secret,
            in_its_channel,
        )?;
        if let Some((_, words)) = about {
            text = words;
        }
        Some(quote)
    });
    let name = names
        .names
        .get(by)
        .map_or("Someone who left", String::as_str);
    let author = match agent {
        // What the writer says is one of their own agents: shown as theirs.
        Some(agent) => Author {
            id: format!("{by}/{agent}"),
            name: format!(
                "{} ({})",
                crate::chat::display_name(agent),
                crate::chat::display_name(name)
            ),
            role: Role::Guest,
        },
        None => Author::guest(by, name),
    };
    let to = data["to"]["agent"].as_str().map(str::to_string);
    // A request to a member's own agent names whose it is: only the host's agents go unnamed.
    let label = match (&to, data["to"]["member"].as_str()) {
        (Some(agent), Some(member)) if member != names.host => format!(
            "{agent} ({})",
            crate::chat::display_name(
                names
                    .names
                    .get(member)
                    .map_or("Someone who left", String::as_str)
            )
        ),
        _ => to.clone().unwrap_or_default(),
    };
    Event::Sent {
        id: format!("{FROM_SERVER}{id}"),
        at,
        text,
        to: project.to_string(),
        label,
        cook: to,
        context,
        author,
        ticket: None,
        group_id: None,
        unwatched: false,
    }
}

/// A quote of what the server knows as `re`, when `said` has it in the reply's own channel, as
/// `encodeReply` in `src/replyLogic.ts` writes one: once its words are deleted here, the quote's go
/// with them.
fn quoting(
    said: &[&Event],
    re: &str,
    image: Option<u16>,
    secret: &str,
    in_its_channel: &dyn Fn(&str) -> bool,
) -> Option<String> {
    let asked = |message: &str| {
        said.iter().find_map(|e| match e {
            Event::Sent {
                id, cook, label, ..
            } if id == message => Some(cook.as_ref().unwrap_or(label).as_str()),
            _ => None,
        })
    };
    let (id, source, from, text) = said.iter().find_map(|e| match e {
        Event::Sent {
            id, author, text, ..
        }
        | Event::Steered {
            id, author, text, ..
        } if id == re || id.strip_prefix(FROM_SERVER) == Some(re) => {
            let from = match author.name.trim() {
                "" => "Owner",
                name => name,
            };
            Some((id, format!("message|{id}"), from, text))
        }
        Event::Posted { id, text, .. } if id == re => {
            Some((id, format!("posted|{id}"), "Concierge", text))
        }
        Event::Reply {
            id,
            file,
            seq,
            text,
            ..
        } if file.strip_prefix(FILE).map_or_else(
            || reply_id(secret, id, file, *seq) == re,
            |there| there == re,
        ) =>
        {
            let from = asked(id).filter(|who| !who.is_empty());
            Some((
                id,
                format!("reply|{id}|{file}"),
                from.unwrap_or("Concierge"),
                text,
            ))
        }
        _ => None,
    })?;
    if !in_its_channel(id) {
        return None;
    }
    let mut quote = json!({"id": id, "source": source, "from": from, "text": quoted_words(text)});
    if let Some(image) = image.filter(|_| !text.is_empty()) {
        quote["image"] = image.into();
        quote["text"] = format!("[Image {image}]").into();
    }
    Some(format!("{QUOTE_START}{quote}{QUOTE_END}"))
}

/// Which picture of the message it answers a web reply's `text` is about, and its own words: `ABOUT`
/// in `src/web/project.ts` says it ahead of them.
fn about_image(text: &str) -> Option<(u16, &str)> {
    let (image, words) = (text.strip_prefix("About image ")?).split_once(":\n\n")?;
    let number: u16 = image.parse().ok()?;
    ((1..=999).contains(&number) && number.to_string() == image).then_some((number, words))
}

/// `text` as a quote holds it: no picture's data, and at most the 8,000 UTF-16 units that
/// `decodeReply` reads.
fn quoted_words(text: &str) -> String {
    let lines: Vec<String> = (text.split('\n'))
        .map(|line| match crate::chat::image_line(line.trim()) {
            Some((alt, _)) => format!("[Image: {}]", &line.trim()[alt]),
            None => line.to_string(),
        })
        .collect();
    let words = lines.join("\n");
    if words.encode_utf16().count() <= 8000 {
        return words;
    }
    let mut left = 8000 - 18;
    let short: String = (words.chars())
        .take_while(|c| {
            let fits = c.len_utf16() <= left;
            left = left.saturating_sub(c.len_utf16());
            fits
        })
        .collect();
    format!("{short}\n[Quote shortened]")
}

/// The project's people as its server names them.
struct Members {
    /// The project's creator: this Mac's signed-in host.
    host: String,
    names: BTreeMap<String, String>,
}

fn members(server: &dyn Server) -> Result<Members, String> {
    let said = server.ask("GET", "/members", None).map_err(String::from)?;
    Ok(Members {
        host: said["host"].as_str().unwrap_or_default().to_string(),
        names: said["members"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| Some((m["id"].as_str()?.into(), m["name"].as_str()?.into())))
            .collect(),
    })
}

/// One pass over every moved project this Mac hosts. One project that can't be brought up to date
/// doesn't hold up the others. Once `running` says to stop, no server is asked: the host is only told
/// of the deletes that wait for one. `changed` is told each project whose channels, or the channel a
/// message is in, aren't as they were.
pub(crate) fn tick_with(
    dir: &Path,
    threads: &Threads,
    projects: &[Project],
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
    server: crate::bd_mirror::ServerOf,
    changed: &dyn Fn(&str),
) {
    for project in projects {
        if !hosts(&project.id) {
            continue;
        }
        if !running() || !crate::bd_mirror::kept_here(project) {
            if let Err(e) = tell_of_deletes(dir, threads, &project.id) {
                crate::applog::write(&format!("chat of {}: {e}", project.name));
            }
            continue;
        }
        let before = channels::view(dir, &project.id).ok();
        let done = match server(&project.id) {
            Ok(s) => sync(dir, threads, &project.id, s.as_ref(), running).map(drop),
            Err(e) => tell_of_deletes(dir, threads, &project.id).and(Err(e)),
        };
        if let Err(e) = done {
            crate::applog::write(&format!("chat of {} on its server: {e}", project.name));
        }
        if channels::view(dir, &project.id).ok() != before {
            changed(&project.id);
        }
    }
}

pub(crate) fn tick(
    bridge: &crate::bridge::KitchenBridge,
    threads: &Threads,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
    changed: &dyn Fn(&str),
) -> crate::bridge::Result<()> {
    let dir = bridge.store().dir();
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    tick_with(
        dir,
        threads,
        &projects,
        hosts,
        running,
        &crate::bd_mirror::server_of(dir),
        changed,
    );
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
