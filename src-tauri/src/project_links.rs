//! Links that let one project's agents read another project's Library, tasks and saved memories,
//! and each project's setting for who may share its data that way. Both projects are the Owner's,
//! run by this Mac's Yoke. A link goes one way and doesn't chain.
//!
//! On one Mac this is a rule and a log, not a wall: agents there run as the same Mac account, which
//! can open every project's files.
//!
//! Kept in `project-links.json`, each change first a line in `project-links.jsonl` with what it was
//! before and how to undo it. When either can't be read or written, nothing is shared. Every read
//! goes through [`ProjectLinks::may_read`] and [`Grant::answer`].

use std::collections::BTreeMap;
use std::io::{self, Read as _, Seek as _, Write as _};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::audit;
use crate::bridge::{BridgeError, KitchenBridge};
use crate::chat::agent;
use crate::room::{self, Member, OwnerAsk, RoomRole};
use crate::store::{read_json, write_json, Project, Store};

const FILE: &str = "project-links.json";
const LOG: &str = "project-links.jsonl";

/// Held across each read, change and write of the files, and from an answer's last check to its log
/// entry. A room saves while it is held, so nothing slow, and no room's lock, is taken under it.
static WRITING: Mutex<()> = Mutex::new(());

fn writing() -> MutexGuard<'static, ()> {
    WRITING.lock().unwrap_or_else(|e| e.into_inner())
}

/// `reader`'s agents may read `source`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Link {
    id: String,
    reader: String,
    source: String,
    /// The member id of the Admin who made it; empty for the Owner.
    by: String,
    by_name: String,
    at: u64,
    /// Why it is over, from when that couldn't be added to the history until it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ended: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    /// Who may share each project's data, by project id: its Owner and Admins (`admins`, also when
    /// it isn't here), its Owner alone (`owner`), or no one (`none`, and anything else).
    #[serde(default)]
    settings: BTreeMap<String, String>,
    #[serde(default)]
    links: Vec<Link>,
    /// The Mac whose outbox may hold answers for a project's agents, by project id: from before the
    /// first one is given until the project is gone and they are deleted.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    answered: BTreeMap<String, String>,
    /// Whatever else the file holds, written back as it was.
    #[serde(flatten)]
    rest: serde_json::Map<String, Value>,
}

impl Saved {
    fn share(&self, project: &str) -> &'static str {
        match self.settings.get(project).map(String::as_str) {
            None | Some("admins") => "admins",
            Some("owner") => "owner",
            Some(_) => "none",
        }
    }

    /// Why `source`'s setting doesn't let the maker with member id `by` share it, if so.
    fn paused(&self, source: &str, by: &str) -> Option<&'static str> {
        match self.share(source) {
            "none" => Some("locked"),
            "owner" if !by.is_empty() => Some("owner_only"),
            _ => None,
        }
    }

    fn between(&self, reader: &str, source: &str) -> Option<&Link> {
        (self.links.iter()).find(|l| l.reader == reader && l.source == source)
    }

    /// End for good each link that `over` gives a reason for. One the history can't take yet is
    /// marked, and nothing is read until it does: it ends then, whatever has changed back.
    fn end(&mut self, dir: &Path, over: impl Fn(&Link) -> Option<&'static str>) -> io::Result<()> {
        let before = self.links.clone();
        let mut done = Ok(());
        self.links.retain_mut(|link| {
            let marked = link.ended.take();
            let Some(why) = marked.or_else(|| over(link).map(String::from)) else {
                return true;
            };
            let now = json!({ "ended": why });
            if let Err(e) = log(dir, "Yoke", "end", json!(link), now, AGAIN) {
                link.ended = Some(why);
                done = Err(e);
            }
            link.ended.is_some()
        });
        if self.links != before {
            self.save(dir)?;
        }
        done
    }

    /// Remember that `project`'s outbox on `host` may hold answers.
    fn keep(&mut self, dir: &Path, project: &str, host: &str) -> io::Result<()> {
        if (self.answered.insert(project.into(), host.into())).as_deref() == Some(host) {
            return Ok(());
        }
        self.save(dir)
    }

    fn save(&self, dir: &Path) -> io::Result<()> {
        write_json(&dir.join(FILE), self)
    }
}

const AGAIN: &str = "link the projects again";
const NOT_ADMIN: &str = "whoever made it is no longer an Admin of the project it reads";

/// Add a change to the history, before it is made: one that can't be logged isn't made.
fn log(dir: &Path, by: &str, action: &str, was: Value, now: Value, undo: &str) -> io::Result<()> {
    let at = crate::chat::now_ms();
    let line = json!({
        "at": at, "by": by, "action": action, "before": was, "after": now, "undo": undo,
    });
    let mut open = std::fs::OpenOptions::new();
    let mut f = (open.create(true).read(true).append(true)).open(dir.join(LOG))?;
    // A crash can leave a torn last line: this one starts on its own.
    let mut last = *b"\n";
    if f.metadata()?.len() > 0 {
        f.seek(io::SeekFrom::End(-1))?;
        f.read_exact(&mut last)?;
    }
    let start = if last == *b"\n" { "" } else { "\n" };
    f.write_all(format!("{start}{line}\n").as_bytes())
}

/// Whether `m` is an Admin who was let in.
fn is_admin(m: &Member) -> bool {
    m.admitted && m.role == RoomRole::Owner
}

/// Whether `p` has moved to its project server. A move that hasn't finished can still fail.
fn moved(dir: &Path, p: &Project) -> bool {
    crate::bd_mirror::kept_here(p) && crate::project_chat::synced(dir, &p.id)
}

/// Whether `p` is run by this Mac's Yoke, with no move to its server begun, and is a project rather
/// than one of the Owner's other Macs.
fn runs_here(dir: &Path, p: &Project) -> bool {
    p.remote_agent != Some(true)
        && !crate::bd_mirror::kept_here(p)
        && !crate::project_chat::synced(dir, &p.id)
}

/// The project list, and the saved links and settings, once the links that are over are ended: those
/// with a project that was removed or has moved to its server, and those whose maker is no longer an
/// Admin of the source. Called with [`WRITING`] held.
fn load(dir: &Path) -> io::Result<(Saved, Vec<Project>)> {
    let mut saved: Saved = read_json(&dir.join(FILE))?.unwrap_or_default();
    let all = (Store::new(dir.into()).load_projects()?)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no project list"))?;
    let here = |id: &str| all.iter().any(|p| p.id == id && !moved(dir, p));
    // A room file that can't be read ends nothing: the open room says whether they are (`stands`).
    let is_admin = |l: &Link| {
        let members = room::saved_members(dir, &l.source);
        let is = |m: &Member| m.id == l.by && is_admin(m);
        members.map_or(true, |all| all.iter().any(is))
    };
    saved.end(dir, |l| {
        if !here(&l.reader) || !here(&l.source) {
            Some("one of the projects was removed or moved to its server")
        } else {
            (!l.by.is_empty() && !is_admin(l)).then_some(NOT_ADMIN)
        }
    })?;
    Ok((saved, all))
}

/// End each link into `source` made by an Admin who, by `still`, no longer is one. `source`'s room
/// says so as it changes, so a role lost and given back doesn't bring a link back.
pub(crate) fn admins_changed(dir: &Path, source: &str, still: impl Fn(&str) -> bool) {
    let _writing = writing();
    let over =
        |l: &Link| (l.source == source && !l.by.is_empty() && !still(&l.by)).then_some(NOT_ADMIN);
    let saved = read_json::<Saved>(&dir.join(FILE));
    if let Err(e) = saved.and_then(|s| s.map_or(Ok(()), |mut s| s.end(dir, over))) {
        eprintln!("yoke: ending links to a project whose Admins changed: {e}");
    }
}

/// End the links of a project that was just removed.
pub(crate) fn project_removed(dir: &Path) -> io::Result<()> {
    let _writing = writing();
    load(dir).map(|_| ())
}

/// Why something here was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Projects can't be linked in this build.
    Off,
    /// It isn't allowed. It never says why, so it tells no one whether a project exists.
    No,
    /// Something that decides it couldn't be read.
    Unread,
    /// Its history or audit log couldn't be written.
    Unsaved,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Refused::Off => "This version of Yoke can't link projects.",
            Refused::No => "You can't link that project.",
            // src/sharingSettings.ts matches these words exactly.
            Refused::Unread => {
                "Yoke couldn't read this project's sharing settings, so nothing is shared."
            }
            Refused::Unsaved => "Yoke couldn't save that, so nothing changed.",
        })
    }
}

impl From<Refused> for BridgeError {
    fn from(r: Refused) -> Self {
        BridgeError::Refused(r.to_string())
    }
}

/// `r`, for what the log says went wrong with the links.
fn or(r: Refused) -> impl Fn(io::Error) -> Refused {
    move |e| {
        eprintln!("yoke: links between projects: {e}");
        r
    }
}

/// Whether projects can be linked: in development builds only.
pub fn on() -> bool {
    tauri::is_dev()
}

/// The links between this Mac's projects.
#[derive(Clone, Copy)]
pub struct ProjectLinks<'a> {
    bridge: &'a KitchenBridge,
    /// Whether projects can be linked at all.
    on: bool,
    /// The bridge again, to delete answers off the thread of a room that asks; without it that
    /// runs in place.
    shared: Option<&'a Arc<KitchenBridge>>,
}

impl<'a> ProjectLinks<'a> {
    pub fn new(bridge: &'a KitchenBridge) -> Self {
        Self::switched(bridge, on())
    }

    /// These links for a room, whose asks don't wait for the Mac that runs the project's agents.
    pub fn off_thread(self, shared: Option<&'a Arc<KitchenBridge>>) -> Self {
        ProjectLinks { shared, ..self }
    }

    pub(crate) fn switched(bridge: &'a KitchenBridge, on: bool) -> Self {
        ProjectLinks {
            bridge,
            on,
            shared: None,
        }
    }

    fn dir(&self) -> &'a Path {
        self.bridge.store().dir()
    }

    fn load(&self) -> Result<(Saved, Vec<Project>), Refused> {
        if !self.on {
            return Err(Refused::Off);
        }
        load(self.dir()).map_err(or(Refused::Unread))
    }

    /// Whether the maker with member id `by` is the Owner, or surely an Admin of `project` now.
    fn stands(&self, by: &str, project: &str) -> bool {
        by.is_empty() || room::is_admitted_owner(self.dir(), project, by)
    }

    /// Whether project `id` is one that `runs_here`.
    fn here(&self, all: &[Project], id: &str) -> bool {
        (all.iter()).any(|p| p.id == id && runs_here(self.dir(), p))
    }

    /// Whether a link made by `by` lets `reader` read `source` now.
    fn holds(&self, saved: &Saved, all: &[Project], reader: &str, source: &str, by: &str) -> bool {
        self.here(all, reader)
            && self.here(all, source)
            && self.stands(by, source)
            && saved.paused(source, by).is_none()
    }

    /// Answer `ask` of the Admin with member id `by`, called `name`, whose role in `project` its
    /// room has just checked. `roster` reads another project's member list from the relay.
    pub fn asked(
        &self,
        project: &str,
        ask: &OwnerAsk,
        (by, name): (&str, &str),
        roster: impl Fn(&str) -> Result<Vec<Member>, String>,
    ) -> Result<Value, Refused> {
        // An empty id is the Owner's, who doesn't ask.
        if by.is_empty() {
            return Err(Refused::No);
        }
        match ask {
            OwnerAsk::LinkProject { source } if self.on => {
                // Only for someone in `source` is the relay asked, so that how long the answer
                // takes doesn't say whether there is such a project.
                let listed = || {
                    let all = roster(source).unwrap_or_else(|e| {
                        eprintln!("yoke: checking an Admin's role in a project to link: {e}");
                        Vec::new()
                    });
                    all.iter().any(|m| m.id == by && is_admin(m))
                };
                if !self.stands(by, source) || !listed() {
                    return Err(Refused::No);
                }
                self.add(project, source, by, name)?;
            }
            OwnerAsk::LinkProject { .. } => return Err(Refused::Off),
            OwnerAsk::UnlinkProject { id } => {
                let before = self.holding();
                self.remove(project, id, name)?;
                // The room is locked while it asks, and that Mac can take long to answer.
                match self.shared.cloned() {
                    None => self.clear_ended(before),
                    Some(bridge) => {
                        let on = self.on;
                        crate::stop::spawn("unlinked-answers", move || {
                            ProjectLinks::switched(&bridge, on).clear_ended(before)
                        });
                    }
                }
            }
            _ => {}
        }
        self.view(project, by, false)
    }

    /// What the window of the Owner, or of the Admin with member id `by`, shows for `project`:
    /// only that it is off when there's nothing to show. `joined`: the Owner's Mac also joined
    /// other people's projects. An Admin gets the name at the other end of each link, its id only
    /// when they are an Admin there too, and nothing of any other project.
    pub fn view(&self, project: &str, by: &str, joined: bool) -> Result<Value, Refused> {
        let off = json!({ "on": false });
        if !self.on {
            return Ok(off);
        }
        let _writing = writing();
        let (saved, all) = self.load()?;
        let dir = self.dir();
        if !all.iter().any(|p| p.id == project) {
            return Ok(off);
        }
        let link = |l: &Link| {
            let (way, other) = match project {
                p if p == l.reader => ("reads", &l.source),
                p if p == l.source => ("read_by", &l.reader),
                _ => return None,
            };
            let name = &all.iter().find(|p| p.id == *other)?.name;
            let other = if self.stands(by, other) { other } else { "" };
            let offline = || (!self.stands(&l.by, &l.source)).then_some("offline");
            let here = self.here(&all, &l.reader) && self.here(&all, &l.source);
            let paused = (saved.paused(&l.source, &l.by))
                .or((!here).then_some("elsewhere"))
                .or_else(offline);
            Some(json!({
                "id": l.id, "way": way, "project": other, "name": name, "by_name": l.by_name,
                "at": l.at, "paused": paused, "may_remove": true,
            }))
        };
        // One whose link is paused is offered too: a new link by `by` replaces it and holds.
        let holds = |source: &str, by: &str| self.holds(&saved, &all, project, source, by);
        let linked = |id: &str| (saved.between(project, id)).is_some_and(|l| holds(id, &l.by));
        let offers = (all.iter())
            .filter(|p| p.id != project && holds(&p.id, by) && !linked(&p.id))
            .map(|p| json!({ "project": p.id, "name": p.name }));
        let owner = by.is_empty();
        let elsewhere = owner && (joined || all.iter().any(|p| moved(dir, p)));
        Ok(json!({
            "on": true, "share_data": saved.share(project), "may_set": owner,
            "links": saved.links.iter().filter_map(link).collect::<Vec<_>>(),
            "offers": offers.collect::<Vec<_>>(),
            "left_out": elsewhere.then_some("elsewhere"),
        }))
    }

    /// Each link that lets a project read another now, as the reader and its source. Empty when
    /// that can't be told.
    fn holding(&self) -> Vec<(Project, Project)> {
        let _writing = writing();
        let Ok((saved, all)) = self.load() else {
            return Vec::new();
        };
        let find = |id: &str| all.iter().find(|p| p.id == id).cloned();
        (saved.links.iter())
            .filter(|l| self.holds(&saved, &all, &l.reader, &l.source, &l.by))
            .filter_map(|l| Some((find(&l.reader)?, find(&l.source)?)))
            .collect()
    }

    /// The projects `reader`'s agents may read now.
    pub fn sources(&self, reader: &str) -> Vec<Project> {
        let links = self.holding().into_iter();
        links
            .filter_map(|(r, s)| (r.id == reader).then_some(s))
            .collect()
    }

    /// Make `change` to the links or to a project, then delete at once the answers lying with agents
    /// who may no longer read the project they came from. A link that ends another way has them
    /// deleted when Yoke next looks in that project's outbox, as do those that couldn't be deleted,
    /// also once the project is gone.
    pub fn change<T, E>(&self, change: impl FnOnce(&Self) -> Result<T, E>) -> Result<T, E> {
        let before = self.holding();
        let done = change(self)?;
        self.clear_ended(before);
        Ok(done)
    }

    /// Delete the answers given under each of the links in `before` that doesn't hold now.
    fn clear_ended(&self, before: Vec<(Project, Project)>) {
        for (reader, source) in before {
            let now = self.sources(&reader.id);
            if !now.iter().any(|s| s.id == source.id) {
                (self.bridge).clear_linked(&reader.id, &reader.kitchen.host, &now);
            }
        }
    }

    /// The projects that aren't among `all` any more whose answers are still to be deleted, each
    /// with its Mac. None while the file can't be read: the next look asks again.
    pub fn left(&self, all: &[Project]) -> BTreeMap<String, String> {
        let saved = read_json::<Saved>(&self.dir().join(FILE)).ok().flatten();
        let mut left = saved.unwrap_or_default().answered;
        left.retain(|id, _| !all.iter().any(|p| p.id == *id));
        left
    }

    /// Delete what is `left` of `reader`'s answers, and forget them once that worked. Called only as
    /// the one look at its outbox, so none is still being written.
    pub fn clear_left(&self, reader: &str, all: &[Project]) -> io::Result<()> {
        let host = self.left(all).remove(reader);
        if !host.is_some_and(|host| self.bridge.clear_linked(reader, &host, &[])) {
            return Ok(());
        }
        let _writing = writing();
        let (mut saved, _) = load(self.dir())?;
        saved.answered.remove(reader);
        saved.save(self.dir())
    }

    /// Set who may share `project`'s data, as the Owner, named `by`.
    pub fn set(&self, project: &str, share_data: &str, by: &str) -> Result<(), Refused> {
        let _writing = writing();
        let (mut saved, all) = self.load()?;
        let known = ["admins", "owner", "none"].contains(&share_data);
        if !known || !all.iter().any(|p| p.id == project) {
            return Err(Refused::No);
        }
        let was = saved.settings.insert(project.into(), share_data.into());
        let was = was.unwrap_or_else(|| "admins".into());
        if was == share_data {
            return Ok(());
        }
        let of = |value: &str| json!({ "project": project, "share_data": value });
        let undo = format!("set it to {was} again");
        log(self.dir(), by, "set", of(&was), of(share_data), &undo)
            .and_then(|_| saved.save(self.dir()))
            .map_err(or(Refused::Unsaved))
    }

    /// Let `reader`'s agents read `source`, as the Admin with member id `by`, or the Owner when
    /// that is empty. A link already there stays as it is, or is replaced if it is paused.
    pub fn add(&self, reader: &str, source: &str, by: &str, name: &str) -> Result<(), Refused> {
        let _writing = writing();
        let (mut saved, all) = self.load()?;
        let link = Link {
            id: format!("lnk_{}", crate::store::new_id()),
            reader: reader.into(),
            source: source.into(),
            by: by.into(),
            by_name: name.into(),
            at: crate::chat::now_ms(),
            ended: None,
        };
        let holds = self.holds(&saved, &all, reader, source, by);
        if reader == source || !self.stands(by, reader) || !holds {
            return Err(Refused::No);
        }
        let old = saved.between(reader, source).cloned();
        if (old.iter()).any(|l| self.holds(&saved, &all, reader, source, &l.by)) {
            return Ok(());
        }
        let undo = "remove the link";
        let logged = log(self.dir(), name, "link", json!(old), json!(link), undo);
        saved.links.retain(|l| Some(l) != old.as_ref());
        saved.links.push(link);
        (logged.and_then(|_| saved.save(self.dir()))).map_err(or(Refused::Unsaved))
    }

    /// Remove the link `id` of `project`, on either side of it, as the Owner or an Admin of
    /// `project`, named `by`. One that is gone already is no error.
    pub fn remove(&self, project: &str, id: &str, by: &str) -> Result<(), Refused> {
        let _writing = writing();
        let (mut saved, _) = self.load()?;
        let found = |l: &Link| l.id == id && (l.reader == project || l.source == project);
        let Some(at) = saved.links.iter().position(found) else {
            return Ok(());
        };
        let link = json!(saved.links.remove(at));
        log(self.dir(), by, "unlink", link, Value::Null, AGAIN)
            .and_then(|_| saved.save(self.dir()))
            .map_err(or(Refused::Unsaved))
    }

    /// The one way to read `source` for `reader`'s agents: a [`Grant`] for one read, given only
    /// while a link between them holds.
    pub fn may_read(&self, reader: &str, source: &str) -> Result<Grant<'a>, Refused> {
        let _writing = writing();
        Ok(Grant {
            links: *self,
            reader: self.check(reader, source)?,
            source: source.into(),
        })
    }

    /// The reader, while a link lets it read `source`. Called with [`WRITING`] held.
    fn check(&self, reader: &str, source: &str) -> Result<Project, Refused> {
        let (saved, all) = self.load()?;
        let link = saved.between(reader, source);
        let holds = link.is_some_and(|l| self.holds(&saved, &all, reader, source, &l.by));
        let reader = all.into_iter().find(|p| p.id == reader);
        reader.filter(|_| holds).ok_or(Refused::No)
    }
}

/// What a read is of.
#[derive(Debug, Clone, Copy)]
pub enum Kind {
    Task,
    Memory,
    Library,
}

/// Leave to read a linked project once. Only [`ProjectLinks::may_read`] makes one, and it lets
/// nothing out: that takes the [`Answer`] it is turned into.
pub struct Grant<'a> {
    links: ProjectLinks<'a>,
    reader: Project,
    source: String,
}

/// Leave to hand over the items it names, whose entry is in the source's audit log. Only
/// [`Grant::answer`] makes one.
#[derive(Debug)]
pub struct Answer {
    ids: Vec<String>,
}

impl Answer {
    /// The items that may be handed over, and no others.
    pub fn ids(&self) -> &[String] {
        &self.ids
    }
}

impl Grant<'_> {
    /// Check the link again and enter in the source's audit log that a request naming `agent` is
    /// given the `ids`, of one `kind`. Without that entry there is no answer.
    pub fn answer(self, agent: &str, kind: Kind, ids: Vec<String>) -> Result<Answer, Refused> {
        let links = &self.links;
        // It can ask another Mac for its roster, so not while the lock is held.
        match agent::member(links.bridge, &self.reader, agent) {
            Ok(agent::Member::Agent | agent::Member::Session) => {}
            Ok(agent::Member::BadName | agent::Member::Stranger) => return Err(Refused::No),
            Err(e) => return Err(or(Refused::Unread)(io::Error::other(e.to_string()))),
        }
        let _writing = writing();
        let reader = links.check(&self.reader.id, &self.source)?;
        (links.load()?.0)
            .keep(links.dir(), &reader.id, &reader.kitchen.host)
            .map_err(or(Refused::Unsaved))?;
        let kind = match kind {
            Kind::Task => "tasks",
            Kind::Memory => "saved memories",
            Kind::Library => "Library items",
        };
        let action = format!(
            "answered a request from the outbox of {} ({}) that named {agent}, with {kind}: {}",
            reader.name,
            reader.id,
            if ids.is_empty() {
                "none".into()
            } else {
                ids.join(", ")
            },
        );
        // The outbox file only claims its sender, and that agent isn't one of this project's, so
        // the entry's own `agent` stays empty and the actor is Yoke, which answered.
        let actor = audit::Actor {
            name: "Yoke".into(),
            kind: "yoke".into(),
            id: None,
        };
        let fact = audit::Fact::new(crate::chat::now_ms(), "linked_read", action, actor);
        audit::record(links.dir(), &self.source, &[fact]).map_err(or(Refused::Unsaved))?;
        Ok(Answer { ids })
    }
}

#[cfg(test)]
mod tests;
