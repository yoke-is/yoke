//! The channels of a project that moved to its server. They are the server's: added, changed and
//! removed there first, by its own checks, then recorded in `channels.rs`'s file, which the window
//! and a send read. A project that hasn't moved has no server here, and keeps them in that file
//! alone.

use std::collections::BTreeSet;
use std::path::Path;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::bridge::{BridgeError, Result};
use crate::channels::{self, Asked, Channel, Listed, Took, View, Was};
use crate::project_tasks::{Refusal, Server};
use crate::store::Project;

/// The server that has `project`'s channels, when it moved to one. Refused while everything is
/// stopped, since a change there would go over the network.
pub(crate) fn server_of(dir: &Path, project: &Project) -> Result<Option<Box<dyn Server>>> {
    if !crate::bd_mirror::kept_here(project) {
        // Its folder says it moved. A change made here alone while that can't be read would leave
        // a channel made private open on the server.
        if channels::any_there(dir, &project.id)? {
            return Err(BridgeError::Refused(
                "Yoke can't tell whether this project is still on its server, so nothing was \
                 changed. Check that the project's folder is there, then try again."
                    .into(),
            ));
        }
        return Ok(None);
    }
    if stopped(dir) {
        return Err(refused_stopped());
    }
    let server = crate::bd_mirror::server_of(dir)(&project.id).map_err(BridgeError::Refused)?;
    let is = holds_channels(dir, &project.id, server.as_ref())?;
    Ok(is.then_some(server))
}

fn stopped(dir: &Path) -> bool {
    dir.join(crate::stop::FILE).exists()
}

fn refused_stopped() -> BridgeError {
    BridgeError::Refused(crate::beads::STOPPED_ON_SERVER.into())
}

/// Runs `change`, a change the host asked for to one of `project`'s channels, and tells `changed`
/// when it failed but left the channels other than they were: the answer to one that worked has
/// them, and an error doesn't.
pub(crate) fn telling<T>(
    dir: &Path,
    project: &str,
    changed: &dyn Fn(&str),
    change: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let before = channels::view(dir, project).ok();
    let done = change();
    if done.is_err() && channels::view(dir, project).ok() != before {
        changed(project);
    }
    done
}

/// Whether `server` has `project`'s channels yet. Its folder says it moved from the start of a
/// move, which can still fail: until the server says it finished, a channel is changed on this Mac,
/// and goes there with the first pass after.
fn holds_channels(dir: &Path, project: &str, server: &dyn Server) -> Result<bool> {
    if crate::project_chat::synced(dir, project) {
        return Ok(true);
    }
    crate::project_tasks::finished(server).map_err(BridgeError::Refused)
}

/// Bring `project`'s channels up to date with its server: those that aren't there are added, then
/// all of them are read from it. Fails, partway, once `running` says to stop.
pub(crate) fn refresh(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
) -> std::result::Result<(), String> {
    // Again when the host changed a channel meanwhile, or one has to be added there again.
    for _ in 0..3 {
        carry(dir, project, server, None, running)?;
        if read(dir, project, server, running)? == Took::All {
            return Ok(());
        }
    }
    Err("the project's channels kept changing while they were read".into())
}

/// Read `project`'s channels from its server, and make those here the same.
fn read(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    running: &dyn Fn() -> bool,
) -> std::result::Result<Took, String> {
    let ask = |path: &str| -> std::result::Result<Value, String> {
        if !running() {
            return Err("everything was stopped while channels were being read".into());
        }
        Ok(server.ask("GET", path, None)?)
    };
    let known = channels::known(dir, project).map_err(|e| e.to_string())?;
    let said = ask("/channels")?;
    let listed: Vec<Listed> =
        serde_json::from_value(said["channels"].clone()).map_err(|e| e.to_string())?;
    // Whoever made the project is listed every private channel.
    let me = server.person().filter(|_| known.misses(&listed));
    let lists_all = match me {
        Some(me) => ask("/members")?["host"].as_str() == Some(&me),
        None => false,
    };
    channels::take(dir, project, &known, &listed, lists_all).map_err(|e| e.to_string())
}

/// Add each channel that isn't on the server there, or `only` that one: those this Mac made before
/// the move, and any removed there with messages in it here. A private one goes with those of its
/// people who are still in the project: the server refuses anyone else. The host may change one
/// while the others are being added, so each is read again just before it is asked for.
fn carry(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    only: Option<&str>,
    running: &dyn Fn() -> bool,
) -> std::result::Result<(), String> {
    let mut members: Option<BTreeSet<String>> = None;
    let missing = channels::not_on_server(dir, project).map_err(|e| e.to_string())?;
    for c in (missing.into_iter()).filter(|c| only.is_none_or(|id| c.id == id)) {
        if !running() {
            return Err("everything was stopped while channels were being added".into());
        }
        let mut add = |used: Option<&str>| -> std::result::Result<_, String> {
            let now = channels::asked_as(dir, project, &c.id, used).map_err(|e| e.to_string())?;
            let Some((c, id)) = now else { return Ok(None) };
            let people = match &c.people {
                None => None,
                Some(people) => {
                    let members = match &members {
                        Some(m) => m,
                        None => members.insert(member_ids(server)?),
                    };
                    let still = people.iter().filter(|p| members.contains(*p));
                    Some(still.collect::<Vec<_>>())
                }
            };
            // Reading the members took a while.
            if !running() {
                return Err("everything was stopped while channels were being added".into());
            }
            let body = json!({ "id": id, "name": c.name, "agents": c.agents, "people": people });
            Ok(Some((id, server.ask("POST", "/channels", Some(body)))))
        };
        let Some((mut id, mut made)) = add(None)? else {
            continue;
        };
        if matches!(&made, Err(r) if r.code.as_deref() == Some("id_used")) {
            let Some(again) = add(Some(&id))? else {
                continue;
            };
            (id, made) = again;
        }
        match made {
            Ok(made) => {
                let there = made_id(&made)?;
                channels::now_on_server(dir, project, &c.id, &id, there)
                    .map_err(|e| e.to_string())?;
            }
            // Refused for good: it stays on this Mac, and the host is told of each message in it
            // that the server doesn't get.
            Err(Refusal {
                code: Some(code), ..
            }) if matches!(code.as_str(), "too_many_channels" | "id_used")
                || code.starts_with("bad_") =>
            {
                channels::refused_there(dir, project, &c.id).map_err(|e| e.to_string())?;
            }
            Err(r) if r.unread() => {
                return Err(
                    "Yoke couldn't read the project server's answer, so it can't tell \
                            whether one of this project's channels was added there. Try again in \
                            a moment."
                        .into(),
                )
            }
            Err(r) => return Err(r.why),
        }
    }
    Ok(())
}

fn member_ids(server: &dyn Server) -> std::result::Result<BTreeSet<String>, String> {
    Ok(ids_of(&server.ask("GET", "/members", None)?["members"]))
}

fn ids_of(members: &Value) -> BTreeSet<String> {
    (members.as_array().into_iter().flatten())
        .filter_map(|m| m["id"].as_str().map(str::to_string))
        .collect()
}

fn made_id(made: &Value) -> std::result::Result<&str, String> {
    (made["id"].as_str()).ok_or_else(|| "The project server didn't name the channel.".into())
}

/// The server's id of channel `id`, which is added there first, alone, if it isn't there. Refused
/// when everything was stopped meanwhile.
fn id_there(dir: &Path, project: &str, server: &dyn Server, id: &str) -> Result<String> {
    if let Some(there) = channels::on_server(dir, project)?.remove(id) {
        return Ok(there);
    }
    if !channels::has(dir, project, id)? {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    }
    carry(dir, project, server, Some(id), &|| !stopped(dir)).map_err(|why| {
        if stopped(dir) {
            refused_stopped()
        } else {
            BridgeError::Refused(why)
        }
    })?;
    channels::on_server(dir, project)?
        .remove(id)
        .ok_or_else(|| refused("no_channel", String::new()))
}

/// Channel `id` as this Mac has it now, for a change to it to be undone.
fn as_it_is(dir: &Path, project: &str, id: &str) -> Result<Option<Channel>> {
    let all = channels::view(dir, project)?.channels;
    Ok(all.into_iter().find(|c| c.id == id))
}

/// `project`'s channels, read from `server` first when the project moved to it and channel `id`
/// isn't only here. None is added there for it, but one asked for already may be.
pub fn latest(dir: &Path, project: &str, server: Option<&dyn Server>, id: &str) -> Result<View> {
    let shared = !channels::is_refused(dir, project, id)?;
    if let Some(server) = server.filter(|_| shared) {
        let mut reads = (0..3).map(|_| {
            look(dir, project, server).map_err(|why| {
                if stopped(dir) {
                    refused_stopped()
                } else {
                    BridgeError::Refused(why)
                }
            })
        });
        let settled = reads.find(|r| !matches!(r, Ok(Took::Stale)));
        settled.unwrap_or_else(|| {
            Err(BridgeError::Refused(
                "The project's channels kept changing while they were read. Try again.".into(),
            ))
        })?;
    }
    channels::view(dir, project)
}

/// A project's server, asked nothing more once everything is stopped.
struct UntilStopped<'a> {
    dir: &'a Path,
    server: &'a dyn Server,
}

impl Server for UntilStopped<'_> {
    fn ask(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> std::result::Result<Value, Refusal> {
        if stopped(self.dir) {
            return Err(Refusal {
                code: None,
                why: crate::beads::STOPPED_ON_SERVER.into(),
            });
        }
        self.server.ask(method, path, body)
    }

    fn person(&self) -> Option<String> {
        self.server.person()
    }
}

/// Read `project`'s channels from its server without adding this Mac's others there. One asked for
/// already may be in the list, not known for this Mac's until its answer is recorded, so those are
/// asked for again first. Ends once everything is stopped.
fn look(dir: &Path, project: &str, server: &dyn Server) -> std::result::Result<Took, String> {
    let server = &UntilStopped { dir, server };
    for id in channels::unanswered(dir, project).map_err(|e| e.to_string())? {
        carry(dir, project, server, Some(&id), &|| !stopped(dir))?;
    }
    // `UntilStopped` refuses once everything is stopped.
    read(dir, project, server, &|| true)
}

/// Why the server didn't change a channel, in words for the host.
fn refused(code: &str, why: String) -> BridgeError {
    BridgeError::Refused(match code {
        "no_channel" => "That channel isn't on the project server.".into(),
        "channel_used" => "Messages were sent in this channel, so it stays.".into(),
        "private" => "This channel is private. Opening it to everyone would show them what was \
                      said in private, so it stays private."
            .into(),
        "no_member" => "Someone chosen isn't in the project any more.".into(),
        "too_many_channels" => "The project has as many channels as it can hold.".into(),
        "bad_name" => "The project server doesn't take that name. Try a shorter one.".into(),
        "owner_only" | "viewer" => "Only an Admin can change the project's channels.".into(),
        _ => why,
    })
}

fn why_not(r: Refusal) -> BridgeError {
    refused(r.code.as_deref().unwrap_or_default(), r.why)
}

/// Ask `server` for a change to a channel. With no answer the server may have made it all the same,
/// so its channels are read again: when they show it, by `made`, it is made, and is logged like
/// any other. None is its answer then. When they can't be read either, `unsure` logs that it may have
/// been made. Not asked once everything is stopped.
fn ask_change(
    dir: &Path,
    project: &str,
    server: &dyn Server,
    (method, path, body): (&str, &str, Value),
    made: &dyn Fn(&[Channel]) -> bool,
    unsure: &dyn Fn(),
) -> Result<Option<Value>> {
    if stopped(dir) {
        return Err(refused_stopped());
    }
    match server.ask(method, path, Some(body)) {
        Ok(said) => Ok(Some(said)),
        Err(r) if r.code.is_some() => Err(why_not(r)),
        Err(r) => {
            let mut reads = (0..3).map(|_| look(dir, project, server));
            let settled = reads.find(|r| *r != Ok(Took::Stale));
            if !settled.is_some_and(|r| r.is_ok()) {
                let why = format!(
                    "{} Yoke couldn't check whether the change was made: look at the channel \
                     again once the server can be reached.",
                    if r.unread() {
                        "Yoke couldn't read the project server's answer."
                    } else {
                        &r.why
                    }
                );
                if !r.maybe_done() {
                    return Err(BridgeError::Refused(why));
                }
                unsure();
                return Err(BridgeError::MaybeMade(why));
            }
            if made(&channels::view(dir, project)?.channels) {
                Ok(None)
            } else if r.unread() {
                // It answered before it was asked again, so nothing is still on its way.
                Err(BridgeError::Refused(
                    "The project server doesn't show that change. Try again.".into(),
                ))
            } else {
                Err(why_not(r))
            }
        }
    }
}

/// Whether a channel's agents or people are the ones asked for, in any order. More than those isn't
/// the change made: someone taken out could still read it.
fn same(now: &Option<Vec<String>>, asked: &Option<Vec<String>>) -> bool {
    let set = |who: &Option<Vec<String>>| who.as_ref().map(|w| BTreeSet::from_iter(w.clone()));
    set(now) == set(asked)
}

/// `channels::add`, on `server` first when the project moved to it.
pub fn add(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    name: &str,
    agents: Option<Vec<String>>,
    people: Option<Vec<String>>,
    by: &str,
) -> Result<(Channel, View)> {
    let Some(server) = server else {
        return channels::add(dir, project, name, agents, people, by);
    };
    let mut channel = channels::draft(dir, project, name, agents, people)?;
    let body = json!({ "name": channel.name, "agents": channel.agents, "people": channel.people });
    let had = channels::view(dir, project)?.channels;
    let asked = channel.clone();
    let is_it = |c: &Channel| {
        c.name == asked.name && same(&c.agents, &asked.agents) && same(&c.people, &asked.people)
    };
    let new = |all: &[Channel]| {
        all.iter()
            .find(|c| is_it(c) && !had.iter().any(|h| h.id == c.id))
            .cloned()
    };
    let change = ("POST", "/channels", body);
    // It has no id here until the server's list shows it.
    let unnamed = Channel {
        id: String::new(),
        ..channel.clone()
    };
    let unsure = || channels::log_unsure(dir, project, &unnamed, Asked::Add, by);
    match ask_change(
        dir,
        project,
        server,
        change,
        &|all| new(all).is_some(),
        &unsure,
    )? {
        Some(made) => channel.id = made_id(&made).map_err(BridgeError::Failed)?.to_string(),
        None => {
            channel = new(&channels::view(dir, project)?.channels)
                .ok_or_else(|| refused("no_channel", String::new()))?;
        }
    }
    let view = channels::add_made(dir, project, &channel, by)?;
    Ok((channel, view))
}

/// Undo of `remove`: `add` a channel as `was`, under a new id, with those who had joined it in it.
/// Its server takes only people who are in the project, so a private one goes without those who have
/// left it since: their names are answered too.
pub fn put_back(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    was: Channel,
    by: &str,
) -> Result<(Channel, View, Vec<String>)> {
    let (people, left) = match (server, was.people) {
        (Some(server), Some(people)) => still_in(&UntilStopped { dir, server }, people)?,
        (_, people) => (people, Vec::new()),
    };
    let (channel, _) = add(dir, project, server, &was.name, was.agents, people, by)?;
    let (channel, view) = channels::rejoin(dir, project, &channel.id, was.joined, by)?;
    Ok((channel, view, left))
}

/// Those of `people` who are still in the project, and the names of those who aren't.
fn still_in(
    server: &dyn Server,
    people: Vec<String>,
) -> Result<(Option<Vec<String>>, Vec<String>)> {
    let said = (server.ask("GET", "/members", None)).map_err(|r| BridgeError::Refused(r.why))?;
    let is_in = ids_of(&said["members"]);
    let (still, left): (Vec<_>, Vec<_>) = people.into_iter().partition(|p| is_in.contains(p));
    let name = |id: &String| {
        (said["former"].as_array().into_iter().flatten())
            .find(|f| f["id"].as_str() == Some(id))
            .and_then(|f| f["name"].as_str())
            .unwrap_or("someone")
            .to_string()
    };
    Ok((Some(still), left.iter().map(name).collect()))
}

/// Channel `here` as it was before a change to it that the server `said` it made, which answers with
/// the channel as it was there. It keeps its id here, and who joined it, which the server doesn't know.
fn was_there(here: Option<Channel>, said: Option<Value>) -> Option<Was> {
    let here = here?;
    let there = said
        .and_then(|said| Channel::deserialize(said.get("was")?).ok())
        .map(|c| Channel {
            id: here.id.clone(),
            at: here.at,
            joined: here.joined.clone(),
            ..c
        });
    Some(Was { here, there })
}

/// `channels::set_people`, on `server` first when the project moved to it.
pub fn set_people(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    id: &str,
    people: Option<Vec<String>>,
    by: &str,
) -> Result<(View, Option<Vec<String>>)> {
    let (mut was, mut there) = (None, None);
    if let Some(server) = server.filter(|_| id != channels::GENERAL) {
        let its = id_there(dir, project, server, id)?;
        let here = as_it_is(dir, project, id)?;
        let path = format!("/channels/{its}");
        there = Some(its);
        let change = ("PATCH", path.as_str(), json!({ "people": people }));
        let made = |all: &[Channel]| {
            (all.iter().find(|c| c.id == id)).is_some_and(|c| same(&c.people, &people))
        };
        let unsure = || {
            if let Some(here) = &here {
                let asked = Channel {
                    people: people.clone(),
                    ..here.clone()
                };
                let before = Asked::People(here.people.as_deref());
                channels::log_unsure(dir, project, &asked, before, by);
            }
        };
        let said = ask_change(dir, project, server, change, &made, &unsure)?;
        was = was_there(here, said);
    }
    channels::set_people_from(dir, project, id, people, by, was, there.as_deref())
}

/// `channels::set_agents`, on `server` first when the project moved to it.
pub fn set_agents(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    id: &str,
    agents: Option<Vec<String>>,
    by: &str,
) -> Result<(View, Option<Vec<String>>)> {
    let agents = channels::chosen_agents(agents)?;
    let (mut was, mut there) = (None, None);
    if let Some(server) = server.filter(|_| id != channels::GENERAL) {
        let its = id_there(dir, project, server, id)?;
        let here = as_it_is(dir, project, id)?;
        let path = format!("/channels/{its}");
        there = Some(its);
        let change = ("PATCH", path.as_str(), json!({ "agents": agents }));
        let made = |all: &[Channel]| {
            (all.iter().find(|c| c.id == id)).is_some_and(|c| same(&c.agents, &agents))
        };
        let unsure = || {
            if let Some(here) = &here {
                let asked = Channel {
                    agents: agents.clone(),
                    ..here.clone()
                };
                let before = Asked::Agents(here.agents.as_deref());
                channels::log_unsure(dir, project, &asked, before, by);
            }
        };
        let said = ask_change(dir, project, server, change, &made, &unsure)?;
        was = was_there(here, said);
    }
    channels::set_agents_from(dir, project, id, agents, by, was, there.as_deref())
}

/// `channels::remove`, on `server` first when the project moved to it, and the channel removed.
pub fn remove(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    id: &str,
    by: &str,
) -> Result<(View, Channel)> {
    let here = as_it_is(dir, project, id)?;
    let done = remove_there(dir, project, server, id, by);
    if let (Err(_), Some(here)) = (&done, here) {
        channels::log_if_gone(dir, project, &here);
    }
    done
}

fn remove_there(
    dir: &Path,
    project: &str,
    server: Option<&dyn Server>,
    id: &str,
    by: &str,
) -> Result<(View, Channel)> {
    // One the server never took is only here.
    let shared = !channels::is_refused(dir, project, id)?;
    let (mut was, mut there) = (None, None);
    // Kept until the channel is removed here too.
    let _removing;
    if let Some(server) = server.filter(|_| shared) {
        // One sent here may not be on the server yet.
        if channels::view(dir, project)?
            .placed
            .values()
            .any(|c| c == id)
        {
            return Err(refused("channel_used", String::new()));
        }
        let its = id_there(dir, project, server, id)?;
        let here = as_it_is(dir, project, id)?;
        let path = format!("/channels/{its}");
        let change = ("DELETE", path.as_str(), json!({}));
        _removing = channels::Removing::new(dir, project, id);
        let made = |all: &[Channel]| !all.iter().any(|c| c.id == id);
        let unsure = || {
            if let Some(here) = &here {
                channels::log_unsure(dir, project, here, Asked::Remove, by);
            }
        };
        let said = ask_change(dir, project, server, change, &made, &unsure)?;
        was = was_there(here, said);
        there = Some(its);
    }
    channels::remove_from(dir, project, id, by, was, there.as_deref())
}

#[cfg(test)]
mod tests;
