//! Chat for a project that moved to its server. The server is the one writer of its chat, so this
//! Mac posts the thread's messages there (the host's own and its agents' replies) and reads back
//! what everyone else said, by event number from where it last stopped, so what was said while it
//! was away is read once it is back. The room carries none of it (`room::Sous::on_server`).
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

/// Said to the host when a pass here had to take the thread as it stands for what was said before
/// the move, since some of it may have been said after.
const CHOSE_START: &str = "This project's chat is on its project server from here on. What was said above this line isn't there, and an answer to something you asked above it won't be either. Say again anything people there need.";

/// Where a moved project's chat stands against its server.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Place {
    /// The newest server event read: the next read asks from here.
    pub seq: u64,
    /// How many of the thread's events have been looked at for posting.
    pub posted: usize,
    /// How many events the thread held when the project was first seen moved: none of them goes to
    /// the server, nor an answer to one of the host's.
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

/// Whether `message` in `project`'s thread `events` may already be on its server: the project
/// moved, and the message was said after the move, so it is posted within seconds.
pub(crate) fn may_be_on_server(dir: &Path, project: &str, events: &[Event], message: &str) -> bool {
    let Ok(Some(place)) = read_json::<Place>(&path(dir, project)) else {
        return false;
    };
    events
        .iter()
        .position(|e| matches!(e, Event::Sent { id, .. } if id == message))
        .is_some_and(|i| i >= place.start)
}

/// Whether thread event id `id` names a message read from the server.
pub fn from_server(id: &str) -> bool {
    id.starts_with(FROM_SERVER)
}

/// Where the server's chat starts when a pass here has to choose: at the line that tells the host so,
/// which an earlier pass that couldn't save its place may have left. A thread with nothing in it
/// starts there, untold.
fn chosen_start(threads: &Threads, project: &str) -> Result<usize, String> {
    let line = |events: &[Event]| {
        events.iter().rposition(|e| {
            matches!(e, Event::Sent { text, author, .. }
                if author.role == Role::Notice && text == CHOSE_START)
        })
    };
    let events = threads.load(project).map_err(|e| e.to_string())?;
    if events.is_empty() {
        return Ok(0);
    }
    if let Some(at) = line(&events) {
        return Ok(at);
    }
    tell(threads, project, CHOSE_START)?;
    let events = threads.load(project).map_err(|e| e.to_string())?;
    Ok(line(&events).unwrap_or(events.len()))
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
    let mut place = match saved {
        Some(place) => place,
        // bd is read-only from the start of a move, which can still fail: until the server says it
        // finished, the chat is this Mac's.
        None if !project_tasks::finished(server)? => return Ok(Place::default()),
        // First seen moved: what the thread held before stays on this Mac, and only what is said
        // from now on goes to the server.
        None => {
            let held = chosen_start(threads, project)?;
            Place {
                posted: held,
                start: held,
                ..Place::default()
            }
        }
    };
    let posted = post_new(dir, threads, project, server, running, &mut place);
    save(dir, project, &place)?;
    posted?;
    let heard = read_new(dir, threads, project, server, running, &mut place);
    save(dir, project, &place)?;
    heard?;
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
    /// Who sent each message a room guest sent here, by id, but for those answered before the move:
    /// a later edit of such an answer stays here with it. The room carries no answer after the move,
    /// so one goes to the server, where the guest is.
    guests: HashMap<&'a str, &'a str>,
}

impl<'a> Outgoing<'a> {
    /// For `events`, of which the first `start` were there before the move.
    fn of(events: &'a [Event], start: usize) -> Outgoing<'a> {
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
        let mut guests = HashMap::new();
        let answered: HashSet<&str> = (events.iter().take(start))
            .filter_map(|e| match e {
                Event::Reply {
                    id, is_final: true, ..
                } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        for (i, e) in events.iter().enumerate() {
            if let Event::Sent {
                id,
                cook,
                label,
                group_id,
                author,
                ..
            } = e
            {
                let group = group_id.as_deref();
                let agent = cook.clone().unwrap_or_else(|| label.clone());
                sends.entry(id.as_str()).or_insert((agent, group));
                if author.role == Role::Guest && !from_server(id) && !answered.contains(id.as_str())
                {
                    guests.insert(id.as_str(), author.name.as_str());
                }
                let goes = i >= start
                    && author.role == Role::Host
                    && !from_server(id)
                    && !deleted.contains(id.as_str());
                if !goes {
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
                    }
                }
            }
        }
        Outgoing {
            deleted,
            posts,
            posts_as,
            sends,
            guests,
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
            // A reply read from the server names its server id as its file. A progress note
            // isn't an answer: only the final reply goes.
            Event::Reply {
                id,
                file,
                seq,
                text,
                is_final: true,
                ..
            } if !file.starts_with(FILE) && !self.deleted.contains(id.as_str()) => {
                let (asked, group) = self.sends.get(id.as_str())?;
                // The guest's own message isn't there to answer, so the text says whose answer it is.
                if let Some(guest) = self.guests.get(id.as_str()) {
                    let answer = shared(text);
                    if answer.is_empty() {
                        return None;
                    }
                    // Apart, so nothing in a name can hide the answer.
                    let guest = match shared(guest) {
                        name if name.is_empty() => "a guest".to_string(),
                        name => name,
                    };
                    let text = format!("Answer to {guest}:\n\n{answer}");
                    return Some((
                        reply_id(id, file, *seq),
                        json!({ "text": text, "agent": asked }),
                    ));
                }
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
                    reply_id(id, file, *seq),
                    json!({ "text": shared(text), "re": re, "agent": asked }),
                ))
            }
            _ => None,
        }
    }
}

/// What of a message's text goes to the server, which keeps it in plain text that everyone in the
/// project can read: Yoke's markers, the paths of attached files and pictures stay on this Mac, as
/// they do from a shared item's link.
fn shared(text: &str) -> String {
    crate::item_share_snapshots::shared_text(text)
}

/// The id an agent's reply goes to the server under: made from the message it answers and its
/// place among the answers, so the same reply is posted once.
fn reply_id(id: &str, file: &str, seq: Option<u32>) -> String {
    let key = format!("{id}|{file}|{}", seq.map_or(-1, i64::from));
    let digest = ring::digest::digest(&ring::digest::SHA256, key.as_bytes());
    let hex: String = digest.as_ref()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("r{hex}")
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

fn post_each(
    dir: &Path,
    threads: &Threads,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
    place: &mut Place,
) -> Result<(), String> {
    let events = threads.load(project).map_err(|e| e.to_string())?;
    let outgoing = Outgoing::of(&events, place.start);
    let from = place.posted.min(events.len());
    let view = channels::view(dir, project).map_err(|e| e.to_string())?;
    let mut on_server: Option<BTreeSet<String>> = None;
    for (i, e) in events.iter().enumerate().skip(from) {
        if !running() {
            return Ok(());
        }
        if let Some((id, mut body)) = outgoing.post(e) {
            // An answer to a message set aside stays here with it.
            let re = body["re"].as_str().unwrap_or_default();
            if !re.is_empty() && place.not_posted.iter().any(|(set, _)| set == re) {
                place.posted = i + 1;
                continue;
            }
            let channel = channels::added_of(&view, e).map_or(channels::GENERAL, |c| &c.id);
            if channel != channels::GENERAL {
                let known = match &on_server {
                    Some(known) => known,
                    None => on_server.insert(server_channels(server)?),
                };
                if !known.contains(channel) {
                    let why = "Its channel isn't on the project server.".to_string();
                    set_aside(threads, project, place, id, why)?;
                    place.posted = i + 1;
                    continue;
                }
            }
            body["id"] = json!(id);
            body["channel"] = json!(channel);
            match server.ask("POST", "/messages", Some(body)) {
                Ok(_) => {}
                // Refused for a reason that would hold: sent again it would be refused again.
                Err(Refusal {
                    code: Some(code), ..
                }) if lasting(&code) => set_aside(threads, project, place, id, refused(&code))?,
                // Not asked, or refused for now: it goes again, under the same id, after a wait.
                Err(r) => return Err(r.why),
            }
        }
        place.posted = i + 1;
    }
    Ok(())
}

fn server_channels(server: &dyn Server) -> Result<BTreeSet<String>, String> {
    let said = server.ask("GET", "/channels", None).map_err(String::from)?;
    Ok(said["channels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["id"].as_str().map(str::to_string))
        .collect())
}

fn refused(code: &str) -> String {
    match code {
        "viewer" => "Viewers can't write in this project.".into(),
        "no_channel" => "Its channel isn't on the project server.".into(),
        "id_used" => "Someone else's message has its id.".into(),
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
                Event::Reply { file, .. } if file.starts_with(FILE) => {
                    Some(file[FILE.len()..].to_string())
                }
                Event::Reply { id, file, seq, .. } => Some(reply_id(id, file, *seq)),
                _ => None,
            })
            .collect();
        let view = channels::view(dir, project).map_err(|e| e.to_string())?;
        let mut new = Vec::new();
        for ev in page["events"].as_array().into_iter().flatten() {
            if ev["kind"] != "message" {
                continue;
            }
            let id = ev["data"]["id"].as_str().unwrap_or_default().to_string();
            if id.is_empty() || !known.insert(id.clone()) {
                continue;
            }
            let channel = ev["ref"].as_str().unwrap_or(channels::GENERAL);
            if channel != channels::GENERAL && !view.channels.iter().any(|c| c.id == channel) {
                place.not_shown.push(id);
                continue;
            }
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
            let e = incoming(project, ev, &id, by, names, &place.asked_of, &events, &new);
            if channel != channels::GENERAL {
                let message = channels::message_of(&e).unwrap_or_default().to_string();
                channels::place(dir, project, &message, channel).map_err(|e| e.to_string())?;
            }
            new.push(e);
        }
        threads
            .add_from_server(project, &new)
            .map_err(|e| e.to_string())?;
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

/// A message read from the server as the thread shows it. An agent's answer to the message it was
/// asked goes under that message, as the web app shows it, when whoever wrote it owns that agent:
/// the host for a message from this Mac, the member a request went to for one from the server.
/// Anything else is its writer's own, under their name.
#[allow(clippy::too_many_arguments)]
fn incoming(
    project: &str,
    ev: &Value,
    id: &str,
    by: &str,
    names: &Members,
    asked_of: &BTreeMap<String, String>,
    thread: &[Event],
    new: &[Event],
) -> Event {
    let data = &ev["data"];
    let at = ev["at"].as_u64().unwrap_or_default();
    let text = data["text"].as_str().unwrap_or_default().to_string();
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
        if let Some((message, _)) = asked.filter(|(m, who)| who == agent && owns(m)) {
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
        context: None,
        author,
        ticket: None,
        group_id: None,
        unwatched: false,
    }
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
/// doesn't hold up the others.
pub(crate) fn tick_with(
    dir: &Path,
    threads: &Threads,
    projects: &[Project],
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
    server: crate::bd_mirror::ServerOf,
) {
    for project in projects {
        if !running() {
            break;
        }
        if !hosts(&project.id) || !crate::bd_mirror::kept_here(project) {
            continue;
        }
        let done =
            server(&project.id).and_then(|s| sync(dir, threads, &project.id, s.as_ref(), running));
        if let Err(e) = done {
            crate::applog::write(&format!("chat of {} on its server: {e}", project.name));
        }
    }
}

pub(crate) fn tick(
    bridge: &crate::bridge::KitchenBridge,
    threads: &Threads,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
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
    );
    Ok(())
}

#[cfg(test)]
mod tests;
