//! Selected item text and the host's refresh loop for live shares.

use crate::beads::{self, Bead};
use crate::bridge::KitchenBridge;
use crate::item_shares::{Kind, More, Ref, Shares, Snapshot, Target};
use crate::rooms::Rooms;
use crate::stop::{self, Halt};
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub(crate) fn shared_text(text: &str) -> String {
    static ATTACHMENTS: OnceLock<Regex> = OnceLock::new();
    static MEDIA: OnceLock<Regex> = OnceLock::new();

    let attachments = ATTACHMENTS.get_or_init(|| {
        Regex::new(r"(?m)(?:\A|\r?\n\r?\n)Attached:\r?\n(?:- /[^\r\n]+\s*)+(?:!\[[^\r\n]*\]\((?:data:image/|yoke-image:)[^\r\n]*\)\s*)*\z").unwrap()
    });
    let media = MEDIA.get_or_init(|| {
        // The address up to its closing bracket, past spaces, escaped characters, a quoted title
        // and bracket pairs in it; one that never closes goes to the end of its line.
        let rest = r#"[^()"\\\r\n]*(?:(?:\\[^\r\n]|"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"|\([^()\\\r\n]*(?:\\[^\r\n][^()\\\r\n]*)*\))[^()"\\\r\n]*)*\)"#;
        let is = "(?:yoke-image:|data:)";
        let address = format!(r"\(\s*(?:<\s*{is}[^<>\\\r\n]*(?:\\[^\r\n][^<>\\\r\n]*)*>{rest}|{is}{rest}|<?\s*{is}[^\r\n]*)");
        Regex::new(&format!(
            r"(?i)(?P<alt>!\[[^\]\r\n]*)?\]{address}|\b(?:yoke-image:|data:[^,\s]*;base64,)[^\s)]+"
        ))
        .unwrap()
    });
    let text = without_markers(text);
    let text = attachments.replace(&text, "\n\n[Attachment omitted]");
    let text = crate::chat::page_references(&text);
    media
        .replace_all(&text, |c: &regex::Captures| {
            // Alt text with a line break or a bracket in it stays; only the address goes.
            if c.name("alt").is_none() && c[0].starts_with(']') {
                "] [Image omitted]"
            } else {
                "[Image omitted]"
            }
        })
        .trim()
        .into()
}

/// `text` as it was written, but for Yoke's own markers.
pub(crate) fn without_markers(text: &str) -> String {
    static MARKERS: OnceLock<Regex> = OnceLock::new();
    let markers = MARKERS.get_or_init(|| Regex::new(r"(?s)<!--\s*yoke:.*?(?:-->|\z)").unwrap());
    // Taking a marker out can join the text around it into another (`<!-- <!-- yoke:a -->yoke:b -->`),
    // so look again a few times, then cut the text at one still there, which keeps it linear.
    let mut text = markers.replace_all(text, "").into_owned();
    for _ in 0..3 {
        let next = markers.replace_all(&text, "");
        if next == text {
            break;
        }
        text = next.into_owned();
    }
    if let Some(m) = markers.find(&text) {
        text.truncate(m.start());
    }
    text
}

/// The clicked row already resolved which turn or reply was displayed. Freeze just that text.
pub fn message_snapshot(target: &Target, title: String, text: String) -> Result<Snapshot, String> {
    if !matches!(target.kind, Kind::Message) || target.id.is_empty() {
        return Err("Choose a chat message to share.".into());
    }
    Ok(Snapshot {
        kind: target.kind,
        id: target.id.clone(),
        title: shared_text(&title),
        text: shared_text(&text),
        who: Vec::new(),
        preview: None,
        host: None,
        names: Vec::new(),
        more: More::default(),
    })
}

/// Said in the Share dialog when the project's tasks can't be read: the bridge's own error can carry
/// a command's output or a path, so it goes to the log instead.
pub(crate) const TASKS_UNREAD: &str =
    "Yoke couldn't read this project's tasks to share the item. Try again in a moment.";

fn tasks_unread(error: impl std::fmt::Display) -> String {
    eprintln!("yoke: couldn't read the project's tasks to share an item ({error})");
    TASKS_UNREAD.into()
}

/// The longest a message's link waits for the task list when Yoke holds none yet.
const PILLS_WAIT: Duration = Duration::from_secs(2);

/// The project's name and its tasks as Yoke last read them, for a link made while someone waits.
/// A fresh read takes `bd` seconds, and minutes on a busy Mac. With whether they are known to be
/// all the project has now.
fn held_beads(bridge: &KitchenBridge, project: &str) -> Result<(String, Vec<Bead>, bool), String> {
    let project = bridge.store().get_project(project).map_err(tasks_unread)?;
    let (beads, current) = match beads::held(bridge, &project) {
        Some(held) => held,
        None => {
            let read = beads::list_within(bridge, &project, PILLS_WAIT).map_err(tasks_unread)?;
            (read, true)
        }
    };
    Ok((project.name, beads, current))
}

fn project_beads(bridge: &KitchenBridge, project: &str) -> Result<(String, Vec<Bead>), String> {
    let project = bridge.store().get_project(project).map_err(tasks_unread)?;
    let beads = beads::list(bridge, &project).map_err(tasks_unread)?;
    Ok((project.name, beads))
}

/// The project's name as the shared page's banner shows it.
fn shown_name(name: &str) -> Option<String> {
    Some(shared_text(name)).filter(|n| !n.is_empty())
}

/// The project's name for the shared page's banner; none if it can't be read.
pub fn project_name(bridge: &KitchenBridge, project: &str) -> Option<String> {
    shown_name(&bridge.store().get_project(project).ok()?.name)
}

/// A task or epic as Yoke last read it, or read again when that list lacks it. The refresh loop
/// brings its link up to date.
pub fn task_snapshot(
    bridge: &KitchenBridge,
    project: &str,
    target: &Target,
) -> Result<Snapshot, String> {
    let held = held_beads(bridge, project)
        .ok()
        .and_then(|(name, beads, current)| {
            let mut snapshot = snapshot_from_beads(&beads, target)?;
            snapshot.more.ids_incomplete = !current;
            Some((name, snapshot))
        });
    let (name, mut snapshot) = match held {
        Some(found) => found,
        None => {
            let (name, beads) = project_beads(bridge, project)?;
            let snapshot = snapshot_from_beads(&beads, target)
                .ok_or("The selected task or epic could not be found in this project.")?;
            (name, snapshot)
        }
    };
    snapshot.more.project = shown_name(&name);
    Ok(snapshot)
}

/// The task or epic of `project` an agent names by its tracker id or as `task-…` or `epic-…`: from
/// the list Yoke holds, or read again when that lacks it.
pub fn find_item(
    bridge: &KitchenBridge,
    project: &str,
    kind: Kind,
    named: &str,
) -> Result<Target, String> {
    let (word, epic) = match kind {
        Kind::Epic => ("epic", true),
        _ => ("task", false),
    };
    let find = |beads: &[Bead]| {
        let mut found = (beads.iter())
            .filter(|b| is_epic(b) == epic && spellings(b).iter().any(|s| s == named));
        match (found.next(), found.next()) {
            (Some(b), None) => Some(b.id.clone()),
            _ => None,
        }
    };
    let held = held_beads(bridge, project).ok();
    let id = match held.and_then(|(_, beads, _)| find(&beads)) {
        Some(id) => id,
        None => find(&project_beads(bridge, project)?.1)
            .ok_or_else(|| format!("there is no {word} {named:?} in this project"))?,
    };
    Ok(Target { kind, id })
}

/// As the Board reads them (`BLOCK_LABELS` in src/boardLogic.ts).
const BLOCK_LABELS: [&str; 2] = ["blocked", "stalled"];
/// The most task and epic pills one item carries; the rest show as plain words.
const MAX_REFS: usize = 60;

fn is_epic(bead: &Bead) -> bool {
    bead.issue_type == "epic"
}

fn needs_you(bead: &Bead) -> bool {
    bead.status != "closed" && crate::asks::waits_on_person(&bead.labels)
}

/// A task's Board column, as `columnOf` in src/boardLogic.ts works it out.
pub(crate) fn column(bead: &Bead, by_id: &BTreeMap<&str, &Bead>) -> &'static str {
    if bead.status == "closed" {
        return "done";
    }
    let open_blocker = bead.dependencies.iter().any(|d| {
        d.dep_type == "blocks"
            && by_id
                .get(d.depends_on_id.as_str())
                .is_some_and(|b| b.status != "closed")
    });
    if bead.status == "blocked"
        || needs_you(bead)
        || bead
            .labels
            .iter()
            .any(|l| BLOCK_LABELS.contains(&l.as_str()))
        || open_blocker
    {
        return "blocked";
    }
    if bead.status == "in_progress" && beads::start_refusal(bead).is_none() {
        return "in_progress";
    }
    "backlog"
}

/// Each bead's tasks, by the bead's id.
type Kids<'a> = BTreeMap<&'a str, Vec<&'a Bead>>;

fn kids_of(beads: &[Bead]) -> Kids<'_> {
    let mut kids: Kids = BTreeMap::new();
    for bead in beads {
        if let Some(parent) = bead.parent.as_deref() {
            kids.entry(parent).or_default().push(bead);
        }
    }
    kids
}

/// Any bead's status: an epic's from its tasks (`epicColumn` in src/boardLogic.ts), and whether
/// it, or for an epic one of its open tasks, waits on its person (`beadMark`). The cases both
/// follow are in test-fixtures/board-columns.json.
fn status(bead: &Bead, kids: &Kids, by_id: &BTreeMap<&str, &Bead>) -> (&'static str, bool) {
    if !is_epic(bead) {
        return (column(bead, by_id), needs_you(bead));
    }
    let kids = kids.get(bead.id.as_str()).map_or(&[][..], Vec::as_slice);
    let cols: Vec<&str> = kids.iter().map(|k| column(k, by_id)).collect();
    let own = column(bead, by_id);
    let col = if own == "done" {
        "done"
    } else if needs_you(bead) {
        "blocked"
    } else if !cols.is_empty() && cols.iter().all(|c| *c == "done") {
        "done"
    } else if own == "blocked" || cols.contains(&"blocked") {
        "blocked"
    } else if cols.contains(&"in_progress") || cols.contains(&"done") {
        "in_progress"
    } else {
        "backlog"
    };
    let needs = col != "done" && (needs_you(bead) || kids.iter().any(|k| needs_you(k)));
    (col, needs)
}

fn label_value(bead: &Bead, prefix: &str) -> Option<String> {
    bead.labels
        .iter()
        .find_map(|l| l.strip_prefix(prefix))
        .map(str::to_string)
}

fn pill(bead: &Bead, kids: &Kids, by_id: &BTreeMap<&str, &Bead>) -> Ref {
    let (status, needs_you) = status(bead, kids, by_id);
    Ref {
        id: bead.id.clone(),
        epic: is_epic(bead),
        status,
        needs_you,
        priority: bead.priority,
        size: label_value(bead, "size:"),
    }
}

/// Whether `text` names `id` on its own, not as part of a longer id (`team-1` in `team-1.2`).
fn names(text: &str, id: &str) -> bool {
    let bytes = text.as_bytes();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    text.match_indices(id).any(|(at, _)| {
        let end = at + id.len();
        let before =
            at == 0 || !(word(bytes[at - 1]) || matches!(bytes[at - 1], b'.' | b'/' | b':'));
        let after = match bytes.get(end) {
            None => true,
            Some(b'.') => !bytes
                .get(end + 1)
                .is_some_and(|b| b.is_ascii_alphanumeric()),
            Some(&b) => !word(b),
        };
        before && after
    })
}

/// The ways a person writes a bead's id: as stored, and by kind (`task-1.2`, `epic-1`).
fn spellings(bead: &Bead) -> [String; 2] {
    let suffix = &bead.id[bead.id.rfind('-').map_or(0, |i| i + 1)..];
    let kind = if is_epic(bead) { "epic" } else { "task" };
    [bead.id.clone(), format!("{kind}-{suffix}")]
}

/// Adds the pill of each task or epic `text` names, other than `own` and those already in
/// `refs`, until `refs` holds `MAX_REFS`.
fn add_named(
    refs: &mut Vec<Ref>,
    text: &str,
    own: Option<&str>,
    beads: &[Bead],
    kids: &Kids,
    by_id: &BTreeMap<&str, &Bead>,
) {
    if text.is_empty() {
        return;
    }
    for other in beads {
        if refs.len() >= MAX_REFS {
            break;
        }
        if Some(other.id.as_str()) != own
            && !refs.iter().any(|r| r.id == other.id)
            && spellings(other).iter().any(|s| names(text, s))
        {
            refs.push(pill(other, kids, by_id));
        }
    }
}

/// A frozen message with the pills of the tasks and epics its words name, at their status now.
fn message_from_beads(mut snapshot: Snapshot, beads: &[Bead]) -> Snapshot {
    let by_id: BTreeMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let kids = kids_of(beads);
    add_named(
        &mut snapshot.more.refs,
        &snapshot.text,
        None,
        beads,
        &kids,
        &by_id,
    );
    snapshot
}

/// Why no link is made to a message only the host sees.
const MESSAGE_PRIVATE: &str = "Only you see this message, so it can't be shared by link.";

/// Said when the thread that would tell whether a message is private can't be read.
const MESSAGE_UNREAD: &str =
    "Yoke couldn't read this chat to share the message. Try again in a moment.";

/// The displayed message, frozen with its project's name and the pills of the tasks and epics it
/// names. A project whose tracker can't be read in time still shares the message, with plain words.
/// Refused for a message only the host sees.
pub fn shared_message(
    bridge: &KitchenBridge,
    project: &str,
    target: &Target,
    title: String,
    text: String,
) -> Result<Snapshot, String> {
    let mut snapshot = message_snapshot(target, title, text)?;
    // Asked of the thread: the words the window sends no longer say so.
    let private = crate::chat::Threads::new(bridge.store().dir())
        .stays_with_host(project, &target.id)
        .map_err(|e| {
            eprintln!("yoke: couldn't read the thread to share a message ({e})");
            MESSAGE_UNREAD
        })?;
    if private {
        return Err(MESSAGE_PRIVATE.into());
    }
    match held_beads(bridge, project) {
        Ok((name, beads, current)) => {
            snapshot.more.project = shown_name(&name);
            snapshot.more.ids_incomplete = !current;
            snapshot.more.id_prefixes =
                crate::item_share_ids::prefixes(beads.iter().map(|b| b.id.as_str()));
            Ok(message_from_beads(snapshot, &beads))
        }
        Err(_) => {
            snapshot.more.project = project_name(bridge, project);
            snapshot.more.ids_incomplete = true;
            Ok(snapshot)
        }
    }
}

/// The people a line of the chat names itself: the guest whose line it is, and the person whose
/// own agent it is from or about.
fn names_in(e: &crate::chat::Event) -> Vec<String> {
    use crate::chat::Event;
    let author = match e {
        Event::Sent { author, .. }
        | Event::Bot { author, .. }
        | Event::Steered { author, .. }
        | Event::Interrupted { author, .. }
        | Event::Reaction { author, .. }
        | Event::AskedAgain { author, .. } => Some(author),
        _ => None,
    };
    let guest = author
        .filter(|a| a.role == crate::chat::Role::Guest)
        .map(|a| a.name.as_str());
    let agents = match e {
        Event::Bot { alias, from, .. } => crate::room::person_in(from, alias),
        _ => None,
    };
    guest.into_iter().chain(agents).map(Into::into).collect()
}

/// Everyone in the project whose name a thread may hold, for Hide sensitive data to hide: those the
/// `window` names, who may not be read yet, those the room lists, and those who wrote in the chat,
/// who may have left since. An error when this Mac can't read who they are.
pub fn people_known(
    dir: &std::path::Path,
    project: &str,
    window: Vec<String>,
    rooms: &Rooms,
) -> Result<Vec<String>, String> {
    let unread = |e: String| {
        eprintln!("yoke: couldn't read who is in the project to bring a link up to date ({e})");
        MESSAGE_UNREAD.to_string()
    };
    let events = crate::chat::Threads::new(dir)
        .load(project)
        .map_err(|e| unread(e.to_string()))?;
    let wrote = events.iter().flat_map(names_in);
    let listed = rooms.listed(project).map_err(unread)?;
    let mut people = window;
    for name in listed.into_iter().map(|m| m.name).chain(wrote) {
        if !name.trim().is_empty() && !people.contains(&name) {
            people.push(name);
        }
    }
    Ok(people)
}

/// Whether a thread's link may take in what the thread holds now: not once any of it was written
/// in a private channel, whose people never chose to share it, or in one that may have been private
/// with no record of when, nor once it was named while in a private one. Nothing it can't read
/// counts as open.
pub fn thread_open(dir: &std::path::Path, project: &str, target: &Target) -> Result<bool, String> {
    let read = || -> crate::bridge::Result<bool> {
        let events = crate::chat::Threads::new(dir).load(project)?;
        // Read after the thread: a message is in its channel before it is in the thread.
        let view = crate::channels::view(dir, project)?;
        // Without the room's keys, a lost record can't tell what was private.
        crate::room::keyed(dir, project)?;
        let written = crate::channels::written(dir, project)?.through(&view, &events);
        let message = crate::chat::shared_id(&target.id);
        Ok(!crate::channels::named_in_private(&written.1, message)
            && crate::room::answer_names::all_open(&events, &view, &written, message, |channel| {
                crate::channels::may_have_been_private(dir, project, channel)
            }))
    };
    read().map_err(|e| {
        eprintln!("yoke: couldn't read the thread to bring its link up to date ({e})");
        MESSAGE_UNREAD.into()
    })
}

fn snapshot_from_beads(beads: &[Bead], target: &Target) -> Option<Snapshot> {
    let bead = beads.iter().find(|bead| {
        bead.id == target.id
            && match target.kind {
                Kind::Message => false,
                Kind::Task => !is_epic(bead),
                Kind::Epic => is_epic(bead),
            }
    })?;
    let by_id: BTreeMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let kids = kids_of(beads);
    let text = shared_text(&bead.description);
    let (col, needs) = status(bead, &kids, &by_id);
    let parent = bead
        .parent
        .as_deref()
        .and_then(|p| by_id.get(p).copied())
        .filter(|p| is_epic(p));
    let mut refs: Vec<Ref> = parent.map(|p| pill(p, &kids, &by_id)).into_iter().collect();
    // Every task counts in its lane. Past the cap, the ones that need someone stay as pills.
    let tasks: Vec<Ref> = kids
        .get(bead.id.as_str())
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|k| pill(k, &kids, &by_id))
        .collect();
    let mut task_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    for task in &tasks {
        *task_counts.entry(task.status).or_default() += 1;
    }
    // The Board's attention order: someone must act, then waiting, then moving, then idle.
    let urgency = |r: &Ref| match (r.status, r.needs_you) {
        ("blocked", true) => 0,
        ("blocked", false) => 1,
        ("in_progress", _) => 2,
        ("backlog", _) => 3,
        _ => 4,
    };
    let mut shown: Vec<usize> = (0..tasks.len()).collect();
    shown.sort_by_key(|&i| urgency(&tasks[i]));
    shown.truncate(MAX_REFS - refs.len());
    shown.sort_unstable();
    let children: Vec<String> = shown.iter().map(|&i| tasks[i].id.clone()).collect();
    refs.extend(shown.into_iter().map(|i| tasks[i].clone()));
    add_named(&mut refs, &text, Some(&bead.id), beads, &kids, &by_id);
    Some(Snapshot {
        kind: target.kind,
        id: target.id.clone(),
        title: shared_text(&bead.title),
        text,
        who: Vec::new(),
        preview: None,
        host: None,
        names: Vec::new(),
        more: More {
            project: None,
            status: Some(col),
            needs_you: needs,
            priority: bead.priority,
            size: label_value(bead, "size:"),
            risk: label_value(bead, "risk:"),
            labels: bead
                .labels
                .iter()
                .filter(|l| !l.starts_with("size:") && !l.starts_with("risk:"))
                .cloned()
                .collect(),
            parent: parent.map(|p| p.id.clone()),
            children,
            task_counts,
            refs,
            id_prefixes: crate::item_share_ids::prefixes(beads.iter().map(|b| b.id.as_str())),
            ids_incomplete: false,
        },
    })
}

const EVERY: Duration = Duration::from_secs(20);

struct Publisher {
    shares: Arc<Shares>,
    rooms: Arc<Rooms>,
    bridge: Arc<KitchenBridge>,
    may_publish: Arc<dyn Fn() -> bool + Send + Sync>,
    /// A timed-out Stop can leave a pass inside a tracker read or HTTP call. Its successor waits
    /// to make a pass until that one leaves, even if Resume timed out waiting for the thread.
    publishing: Mutex<()>,
}

impl Publisher {
    fn tick(&self, may_send: &dyn Fn() -> bool) {
        let Ok(_publishing) = self.publishing.try_lock() else {
            return;
        };
        if !may_send() {
            return;
        }
        for (project, target) in self.shares.unsent().unwrap_or_default() {
            if !may_send() {
                return;
            }
            if let Ok(Some((room, api))) = self.rooms.item_share_room(&project, false, may_send) {
                let _ = (self.shares).send_again(&project, &target, &room, &api, may_send);
            }
        }
        let Ok(live) = self.shares.live_items() else {
            return;
        };
        let mut projects: BTreeMap<String, Vec<Target>> = BTreeMap::new();
        for (project, target) in live {
            if !matches!(target.kind, Kind::Message) {
                projects.entry(project).or_default().push(target);
            }
        }
        for (project, targets) in projects {
            if !may_send() {
                return;
            }
            let Ok((name, beads)) = project_beads(&self.bridge, &project) else {
                continue;
            };
            let name = shown_name(&name);
            let mut snapshots = targets
                .into_iter()
                .filter_map(|target| {
                    snapshot_from_beads(&beads, &target).map(|mut snapshot| {
                        snapshot.more.project.clone_from(&name);
                        (target, snapshot)
                    })
                })
                .peekable();
            if snapshots.peek().is_none() || !may_send() {
                continue;
            }
            // An item-only room may never have a websocket, and refreshing must never create one.
            let rooms: Vec<_> = self
                .rooms
                .item_share_room(&project, false, may_send)
                .ok()
                .flatten()
                .into_iter()
                .chain(self.rooms.earlier_item_share_room(&project))
                .collect();
            let people: Vec<String> = self
                .rooms
                .members(&project)
                .into_iter()
                .map(|member| member.name)
                .collect();
            for (target, snapshot) in snapshots {
                for (room, api) in &rooms {
                    if !may_send() {
                        return;
                    }
                    // `Shares` compares against the last confirmed plaintext before making a
                    // request. Failure keeps that value so a later pass can retry the snapshot.
                    let _ = self
                        .shares
                        .refresh(&project, &target, &snapshot, &people, room, api, may_send);
                }
            }
        }
    }
}

#[derive(Default)]
struct Worker {
    halted: bool,
    cancel: Option<Arc<AtomicBool>>,
}

pub struct Refresh {
    publisher: Arc<Publisher>,
    worker: Mutex<Worker>,
    loops: Mutex<Vec<JoinHandle<()>>>,
}

impl Refresh {
    pub fn new(
        shares: Arc<Shares>,
        rooms: Arc<Rooms>,
        bridge: Arc<KitchenBridge>,
        may_publish: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            publisher: Arc::new(Publisher {
                shares,
                rooms,
                bridge,
                may_publish,
                publishing: Mutex::new(()),
            }),
            worker: Mutex::default(),
            loops: Mutex::default(),
        })
    }

    pub fn start(&self) {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        if worker.halted || worker.cancel.is_some() {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        worker.cancel = Some(Arc::clone(&cancel));
        let publisher = Arc::clone(&self.publisher);
        stop::keep(
            &self.loops,
            stop::spawn("item-shares", move || {
                let stopped = || cancel.load(Ordering::SeqCst);
                let may_send = || !stopped() && (publisher.may_publish)();
                while !stopped() {
                    publisher.tick(&may_send);
                    let until = Instant::now() + EVERY;
                    while !stopped() && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            }),
        );
    }
}

impl Halt for Refresh {
    fn halt(&self) {
        let mut worker = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        worker.halted = true;
        if let Some(cancel) = worker.cancel.take() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    fn settle(&self) {
        stop::wait_ended(&self.loops, stop::SETTLE_LIMIT);
    }

    fn resume(&self) {
        self.worker.lock().unwrap_or_else(|e| e.into_inner()).halted = false;
        self.start();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thread_with_anything_written_in_private_is_never_open_to_its_link() {
        use crate::channels;
        let d = tempfile::tempdir().unwrap();
        let (c, _) = channels::add(d.path(), "P", "Plans", None, None, "Ana").unwrap();
        let people = |to: Option<Vec<String>>| {
            channels::set_people(d.path(), "P", &c.id, to, "Ana").unwrap()
        };
        let line = |e: serde_json::Value| {
            let e = [serde_json::from_value(e).unwrap()];
            (crate::chat::Threads::new(d.path()).add_from_server("P", &e)).unwrap();
        };
        let ask = |id: &str, at: u64, to: Option<&str>| {
            channels::place(d.path(), "P", id, &c.id).unwrap();
            let quote = |to| {
                format!("[Quoted Yoke message]\n{{\"source\":\"reply\",\"id\":\"{to}\",\"created_at\":1,\"text\":\"\"}}")
            };
            line(
                serde_json::json!({"type": "sent", "id": id, "at": at, "text": "?", "to": "P", "label": "C", "context": to.map(quote)}),
            );
        };
        let answer = |id: &str, at: u64| {
            line(
                serde_json::json!({"type": "reply", "id": id, "at": at, "file": format!("{id}-{at}.md"), "seq": null, "is_final": true, "text": "Done."}),
            );
        };
        let open = |root: &str| {
            let target = Target {
                kind: Kind::Message,
                id: format!("thread-{root}"),
            };
            thread_open(d.path(), "P", &target)
        };
        ask("A", 1, None);
        answer("A", 2);
        ask("X", 3, None);
        assert_eq!((open("A"), open("X")), (Ok(true), Ok(true)));
        assert_eq!(open("gone"), Ok(false));

        people(Some(vec!["m1".into()]));
        assert_eq!(open("A"), Ok(false), "its channel is private now");
        ask("B", 4, Some("A"));
        people(None);
        assert_eq!(open("A"), Ok(false), "a reply was written in private");
        assert_eq!(
            open("X"),
            Ok(true),
            "another thread there is as open as before"
        );
        answer("B", 5);
        assert_eq!(open("A"), Ok(false));

        let name = |root: &str, to: &str| {
            channels::name_thread(d.path(), "P", root, to, "Ana", false).unwrap();
        };
        ask("Y", 6, None);
        name("X", "Launch");
        name("Y", "Pricing");
        assert_eq!(
            (open("X"), open("Y")),
            (Ok(true), Ok(true)),
            "named in the open"
        );
        people(Some(vec!["m1".into()]));
        name("Y", "Pricing slips");
        people(None);
        assert_eq!(open("Y"), Ok(false), "named in private");
        name("Y", "Pricing day");
        assert_eq!(open("Y"), Ok(false), "whatever it is named since");
        assert_eq!(open("X"), Ok(true), "another thread's name");

        let log = d.path().join("channels/P.jsonl");
        let kept = std::fs::read(&log).unwrap();
        std::fs::remove_file(&log).unwrap();
        assert_eq!(
            open("X"),
            Ok(false),
            "nothing says it was never private before"
        );
        std::fs::write(&log, kept).unwrap();
        assert_eq!(open("X"), Ok(true));

        let thread = d.path().join("threads/P.jsonl");
        std::fs::remove_file(&thread).unwrap();
        std::fs::create_dir(&thread).unwrap();
        assert!(open("X").is_err(), "unread is never open");
    }

    #[test]
    fn a_name_the_dialog_lists_as_private_keeps_a_threads_link_as_it_is() {
        use crate::channels;
        let d = tempfile::tempdir().unwrap();
        let (c, _) = channels::add(d.path(), "P", "Plans", None, None, "Ana").unwrap();
        let people = |to: Option<Vec<String>>| {
            channels::set_people(d.path(), "P", &c.id, to, "Ana").unwrap()
        };
        let name = |to: &str| channels::name_thread(d.path(), "P", "A", to, "Ana", false).unwrap();
        // Whether the link may be brought up to date, and what the dialog lists.
        let now = || {
            let target = Target {
                kind: Kind::Message,
                id: "thread-A".into(),
            };
            (
                thread_open(d.path(), "P", &target).unwrap(),
                channels::private_lines(d.path(), "P", "A").unwrap(),
            )
        };
        channels::place(d.path(), "P", "A", &c.id).unwrap();
        let said = serde_json::json!({"type": "sent", "id": "A", "at": 1, "text": "?", "to": "P", "label": "C"});
        let said = [serde_json::from_value(said).unwrap()];
        (crate::chat::Threads::new(d.path()).add_from_server("P", &said)).unwrap();
        name("Launch");
        assert_eq!(now(), (true, vec![]));

        people(Some(vec!["m1".into()]));
        name("Launch slips");
        people(None);
        assert_eq!(now(), (false, vec!["A".to_string()]));
        name("Launch day");
        assert_eq!(
            now(),
            (false, vec![]),
            "nothing of it is private now, but its link stays stopped"
        );
    }

    #[test]
    fn a_message_that_stays_with_the_host_is_never_shared_by_link() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"}]}"#,
        );
        let p = rig.project("box", "chef", "/");
        let dir = rig.bridge.store().dir();
        let sent = |id: &str, text: &str| serde_json::json!({"type": "sent", "id": id, "at": 1, "to": p.id, "label": "sous", "text": text});
        let reply = |id: &str| {
            serde_json::json!({"type": "reply", "id": id, "at": 2, "file": format!("{id}.md"),
                "seq": null, "is_final": true, "text": "Booked."})
        };
        let peer = |name: &str| serde_json::json!({"name": name, "project": p.id});
        let note = |id: &str, about: &str| {
            serde_json::json!({"type": "agent_chat", "id": id, "at": 3, "from": peer("Yoke"),
                "to": peer("you"), "text": "It waits.", "reply_to": about})
        };
        let post = |id: &str, file: &str| serde_json::json!({"type": "posted", "id": id, "at": 4, "file": file, "text": "Posted."});
        let from = crate::chat::FromImessage {
            chat: "c1".into(),
            message: "m1".into(),
            sent: None,
        };
        let quoting = format!("{} Private. -->\nThanks", crate::chat::IMESSAGE_QUOTED);
        let events = [
            sent("own", &crate::chat::imessage_text(&from, "Book the clinic")),
            reply("own"),
            sent("quoting", &quoting),
            reply("quoting"),
            note("about-own", "own"),
            post("unsure-own", "send-unconfirmed-own.md"),
            post("unsure-quoting", "send-unconfirmed-quoting.md"),
            sent("plain", "Ship it"),
            reply("plain"),
            note("about-plain", "plain"),
            post("unsure-plain", "send-unconfirmed-plain.md"),
            post("update", "own.md"),
        ]
        .map(|e| format!("{e}\n"));
        let file = dir.join("threads").join(format!("{}.jsonl", p.id));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, events.concat()).unwrap();
        let read = crate::chat::Threads::new(dir).load(&p.id).unwrap();
        assert_eq!(read.len(), events.len());
        let share = |id: &str| {
            let target = Target {
                kind: Kind::Message,
                id: id.into(),
            };
            // The words the window sends no longer hold the mark.
            shared_message(
                &rig.bridge,
                &p.id,
                &target,
                "Message".into(),
                "Thanks".into(),
            )
        };
        for id in [
            "own",
            "own#0",
            "quoting",
            "quoting#0",
            "about-own",
            "unsure-own",
            "unsure-quoting",
            "thread-own",
            "thread-quoting",
            "thread-unsure-own",
        ] {
            assert_eq!(share(id).err().as_deref(), Some(MESSAGE_PRIVATE), "{id}");
        }
        for id in [
            "plain",
            "plain#0",
            "about-plain",
            "unsure-plain",
            "update",
            "thread-plain",
        ] {
            assert_eq!(share(id).unwrap().text, "Thanks", "{id}");
        }
        // A thread that can't be read may hold a private one.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert_eq!(share("plain").err().as_deref(), Some(MESSAGE_UNREAD));
    }

    #[test]
    fn a_failed_task_read_says_so_in_words_for_people_not_the_commands_output() {
        let raw = "command failed: bd list on local: /Users/someone/.beads: permission denied";
        let said = super::tasks_unread(raw);
        assert_eq!(said, super::TASKS_UNREAD);
        assert!(!said.contains("/Users") && !said.contains("command failed"));
    }

    #[test]
    fn a_live_snapshot_has_only_the_exact_selected_bead() {
        let beads: Vec<Bead> = serde_json::from_value(serde_json::json!([
            {"id":"team-1", "title":"Epic", "issue_type":"epic", "status":"open", "description":"Overview"},
            {"id":"team-1.1", "title":"Only this task", "issue_type":"task", "status":"blocked", "description":"A detail", "assignee":"private teammate", "comments":["private comment"]},
            {"id":"team-1.2", "title":"Another task", "description":"private sibling"},
        ])).unwrap();
        let task = Target {
            kind: Kind::Task,
            id: "team-1.1".into(),
        };
        let snapshot = snapshot_from_beads(&beads, &task).unwrap();
        assert_eq!(snapshot.title, "Only this task");
        assert_eq!(snapshot.text, "A detail");
        assert_eq!(snapshot.more.status, Some("blocked"));
        let epic = Target {
            kind: Kind::Epic,
            id: "team-1".into(),
        };
        let epic = snapshot_from_beads(&beads, &epic).unwrap();
        assert_eq!(epic.text, "Overview");
        assert_eq!(epic.more.status, Some("backlog"));
        // An epic holds its tasks' pills, never their titles, words, people or comments.
        let wire = serde_json::to_string(&epic).unwrap();
        for private in [
            "Only this task",
            "A detail",
            "private teammate",
            "private comment",
            "private sibling",
        ] {
            assert!(!wire.contains(private), "{private} in {wire}");
        }
        let wrong_kind = Target {
            kind: Kind::Epic,
            id: "team-1.1".into(),
        };
        assert!(snapshot_from_beads(&beads, &wrong_kind).is_none());
        let prefix = Target {
            kind: Kind::Task,
            id: "team-1.".into(),
        };
        assert!(snapshot_from_beads(&beads, &prefix).is_none());
    }

    #[test]
    fn a_task_or_epic_carries_its_panel_as_the_board_shows_it() {
        let beads: Vec<Bead> = serde_json::from_value(serde_json::json!([
            {"id":"yoke-7k2", "title":"Voice", "issue_type":"epic", "status":"open", "priority":2, "labels":["risk:high"], "description":"Epic words"},
            {"id":"yoke-7k2.1", "title":"Mic", "issue_type":"task", "status":"closed", "parent":"yoke-7k2", "priority":2},
            {"id":"yoke-7k2.4", "title":"Detect", "issue_type":"task", "status":"in_progress", "parent":"yoke-7k2", "assignee":"eng1", "priority":1, "labels":["size:S"]},
            {"id":"yoke-7k2.5", "title":"Ask", "issue_type":"task", "status":"open", "parent":"yoke-7k2", "priority":2, "labels":["risk:medium", "size:M", "ui"],
             "dependencies":[{"depends_on_id":"yoke-7k2.4", "type":"blocks"}],
             "description":"Waiting on yoke-7k2.4, then task-7k2.1; not yoke-7k2.45, yoke-9.2 or a/yoke-9.\nAsk @Dragon. See epic-9a."},
            {"id":"yoke-7k2.7", "title":"Mock", "issue_type":"task", "status":"in_progress", "parent":"yoke-7k2", "labels":["needs-you"]},
            {"id":"yoke-7k", "title":"Other", "issue_type":"task", "status":"open"},
            {"id":"yoke-9", "title":"Path", "issue_type":"task", "status":"open"},
            {"id":"yoke-9a", "title":"Elsewhere", "issue_type":"epic", "status":"closed"},
        ]))
        .unwrap();
        let task = |id: &str| Target {
            kind: Kind::Task,
            id: id.into(),
        };
        let blocked = snapshot_from_beads(&beads, &task("yoke-7k2.5")).unwrap();
        let more = &blocked.more;
        assert_eq!(
            (more.status, more.needs_you, more.priority),
            (Some("blocked"), false, Some(2))
        );
        assert_eq!(
            (more.size.as_deref(), more.risk.as_deref()),
            (Some("M"), Some("medium"))
        );
        assert_eq!(more.labels, ["ui"]);
        assert_eq!(more.parent.as_deref(), Some("yoke-7k2"));
        assert!(more.children.is_empty());
        // Its epic, then what its words name by id or by kind, each once.
        let ids: Vec<&str> = more.refs.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["yoke-7k2", "yoke-7k2.1", "yoke-7k2.4", "yoke-9a"]);
        let detect = more.refs.iter().find(|r| r.id == "yoke-7k2.4").unwrap();
        assert_eq!(
            detect,
            &Ref {
                id: "yoke-7k2.4".into(),
                epic: false,
                status: "in_progress",
                needs_you: false,
                priority: Some(1),
                size: Some("S".into())
            }
        );
        // Started with nobody Responsible: Backlog, as on the Board; needs-you: Blocked and red.
        let mock = snapshot_from_beads(&beads, &task("yoke-7k2.7")).unwrap();
        assert_eq!(
            (mock.more.status, mock.more.needs_you),
            (Some("blocked"), true)
        );
        let epic = snapshot_from_beads(
            &beads,
            &Target {
                kind: Kind::Epic,
                id: "yoke-7k2".into(),
            },
        )
        .unwrap();
        assert_eq!(
            (epic.more.status, epic.more.needs_you),
            (Some("blocked"), true)
        );
        assert_eq!(
            epic.more.children,
            ["yoke-7k2.1", "yoke-7k2.4", "yoke-7k2.5", "yoke-7k2.7"]
        );
        assert_eq!(epic.more.refs.len(), 4);
        assert_eq!(epic.more.parent, None);
        let wire = serde_json::to_value(&epic).unwrap();
        assert_eq!(wire["status"], "blocked");
        assert_eq!(
            wire["refs"][0],
            serde_json::json!({"id":"yoke-7k2.1","epic":false,"status":"done","priority":2})
        );
        for private in ["Mic", "Detect", "eng1"] {
            assert!(!wire.to_string().contains(private), "{private}");
        }
    }

    #[test]
    fn every_bead_has_the_status_the_board_gives_it() {
        let shared: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/board-columns.json")).unwrap();
        let beads: Vec<Bead> = serde_json::from_value(shared["beads"].clone()).unwrap();
        let by_id: BTreeMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
        let kids = kids_of(&beads);
        for (id, want) in shared["expected"].as_object().unwrap() {
            let (col, needs) = status(by_id[id.as_str()], &kids, &by_id);
            assert_eq!(serde_json::json!([col, needs]), *want, "{id}");
        }
    }

    #[test]
    fn a_long_epic_counts_every_task_and_keeps_the_ones_that_need_someone() {
        let mut list = vec![
            serde_json::json!({"id":"big", "title":"Big", "issue_type":"epic", "status":"open", "parent":"top"}),
            serde_json::json!({"id":"top", "title":"Top", "issue_type":"epic", "status":"open"}),
        ];
        for n in 0..70 {
            list.push(
                serde_json::json!({"id": format!("big.{n}"), "status": "closed", "parent": "big"}),
            );
        }
        list.push(serde_json::json!({"id":"big.70", "status":"open", "parent":"big", "labels":["needs-you"]}));
        list.push(serde_json::json!({"id":"big.71", "status":"blocked", "parent":"big"}));
        let beads: Vec<Bead> = serde_json::from_value(serde_json::Value::Array(list)).unwrap();
        let epic = snapshot_from_beads(
            &beads,
            &Target {
                kind: Kind::Epic,
                id: "big".into(),
            },
        )
        .unwrap();
        let more = &epic.more;
        assert_eq!(
            more.refs.len(),
            MAX_REFS,
            "the epic's own epic counts toward the cap"
        );
        assert_eq!(more.children.len(), MAX_REFS - 1);
        assert_eq!(
            more.task_counts,
            BTreeMap::from([("blocked", 2), ("done", 70)])
        );
        // Kept in the epic's own order, the waiting ones included.
        assert_eq!(more.children.first().map(String::as_str), Some("big.0"));
        assert_eq!(
            more.children[more.children.len() - 2..],
            ["big.70", "big.71"]
        );
    }

    #[test]
    fn an_id_beside_other_scripts_and_punctuation_is_still_named() {
        assert!(names(
            "Siehe «yoke-1» und yoke-2—fertig. 任务yoke-3",
            "yoke-1"
        ));
        assert!(names("yoke-2—fertig", "yoke-2"));
        assert!(names("任务 yoke-3。", "yoke-3"));
        assert!(!names("yoke-1.2", "yoke-1"));
        assert!(names("end of yoke-1.", "yoke-1"));
        assert!(!names("a/yoke-1", "yoke-1"));
        assert!(!names("", "yoke-1"));
    }

    #[test]
    fn a_shared_message_carries_the_pills_of_the_tasks_and_epics_it_names() {
        let beads: Vec<Bead> = serde_json::from_value(serde_json::json!([
            {"id":"yoke-7k2", "title":"Voice", "issue_type":"epic", "status":"open", "priority":1},
            {"id":"yoke-7k2.4", "title":"Detect", "issue_type":"task", "status":"in_progress", "parent":"yoke-7k2", "assignee":"eng1", "priority":2, "labels":["size:S"], "description":"private words"},
            {"id":"yoke-7k2.5", "title":"Ask", "issue_type":"task", "status":"closed", "parent":"yoke-7k2"},
            {"id":"yoke-9", "title":"Unnamed", "issue_type":"task", "status":"open"},
        ]))
        .unwrap();
        let target = Target {
            kind: Kind::Message,
            id: "turn#3".into(),
        };
        let snapshot = message_snapshot(
            &target,
            "Reply".into(),
            "Done with task-7k2.5; yoke-7k2.4 is next under epic-7k2. Not yoke-9.1.".into(),
        )
        .unwrap();
        let snapshot = message_from_beads(snapshot, &beads);
        let ids: Vec<&str> = snapshot.more.refs.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["yoke-7k2", "yoke-7k2.4", "yoke-7k2.5"]);
        assert_eq!(
            snapshot.more.refs[1],
            Ref {
                id: "yoke-7k2.4".into(),
                epic: false,
                status: "in_progress",
                needs_you: false,
                priority: Some(2),
                size: Some("S".into())
            }
        );
        assert_eq!(snapshot.more.refs[2].status, "done");
        // A message stays a message: no panel of its own, and no named task's words or people.
        let wire = serde_json::to_value(&snapshot).unwrap();
        assert!(wire.get("status").is_none());
        for private in ["Detect", "private words", "eng1", "Unnamed"] {
            assert!(!wire.to_string().contains(private), "{private}");
        }
    }

    /// The snapshot, card preview included, that a link to a message reading `text` is made from.
    fn message_link(rig: &crate::bridge::tests::Rig, project: &str, text: &str) -> Snapshot {
        let target = Target {
            kind: Kind::Message,
            id: "m1".into(),
        };
        let words = crate::ItemShareWords {
            title: String::new(),
            text: text.into(),
            who: None,
            author: Some("Dragon".into()),
            people: None,
        };
        let store = crate::store::Store::new(rig.bridge.store().dir().to_path_buf());
        let own = Arc::new(KitchenBridge::open_unresolved(store));
        let rooms = Rooms::at(rig.bridge.store().dir(), own, "http://127.0.0.1:9");
        crate::item_share_snapshot(&rig.bridge, &rooms, project, &target, words).unwrap()
    }

    #[test]
    fn a_message_whose_tasks_cant_be_read_hides_each_id_shaped_word_whole() {
        let rig = crate::bridge::tests::Rig::new();
        rig.kitchen_cases("  list) echo 'no tracker' >&2; exit 1 ;;");
        let folder = rig.dir.path().join("far");
        std::fs::create_dir_all(&folder).unwrap();
        let project = rig.project("box", "chef", folder.to_str().unwrap());
        // A link waits only `PILLS_WAIT` for the list.
        rig.start_scripts();
        let text = "See yoke-zo7pyé, 3d-ab1cd and yoke-zo7py-ab.";
        let snapshot = message_link(&rig, &project.id, text);
        assert_eq!(crate::bridge::tests::lists_run(&rig), 1);
        assert!(snapshot.more.id_prefixes.is_empty(), "nothing was read");
        assert!(snapshot.more.ids_incomplete);
        assert_eq!(
            snapshot.preview.unwrap().text,
            "See task-•••, task-••• and task-•••."
        );
    }

    #[test]
    fn a_card_preview_masks_an_id_of_a_prefix_the_held_tasks_may_lack() {
        use crate::bridge::tests::{embedded_project, shown};
        let (rig, project, manifest) = embedded_project(Duration::from_secs(3600));
        shown(&rig, &project).unwrap();
        let text = "See newapp-zo7py.";
        let preview = || {
            let snapshot = message_link(&rig, &project.id, text);
            assert_eq!(snapshot.more.id_prefixes, ["r"]);
            (snapshot.more.ids_incomplete, snapshot.preview.unwrap().text)
        };
        assert_eq!(preview(), (false, text.into()), "all prefixes are known");
        // Someone else's write, which may have added a task of a new prefix.
        std::fs::write(&manifest, "root-2").unwrap();
        assert_eq!(preview(), (true, "See task-•••.".into()));
    }

    #[test]
    fn an_inline_pictures_address_goes_however_it_is_written() {
        for (text, want) in [
            (
                "a ![two\nlines](data:text/plain,SECRET) b",
                "a ![two\nlines] [Image omitted] b",
            ),
            (
                "a ![x [y]](yoke-image:SECRET) b",
                "a ![x [y]] [Image omitted] b",
            ),
            (
                "a ![x](data:text/plain,one SECRET) b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](data:text/plain,y \"SECRET (1) :)\") b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](<data:text/plain,one SECRET>) b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](< DATA:text/plain,SECRET> 'SECRET') b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](data:image/svg+xml,<svg a=\"b\" c=\"rotate(4)\">SECRET</svg>) b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](data:text/plain,f(1) SECRET) b (c)",
                "a [Image omitted] b (c)",
            ),
            (
                r"a ![x](data:text/plain,Case\)SECRET) b",
                "a [Image omitted] b",
            ),
            (
                r"a ![x](data:image/png,Case\)SECRET) b",
                "a [Image omitted] b",
            ),
            (
                r#"a ![x](data:text/plain,y "S\")SECRET" (\)SECRET)) b"#,
                "a [Image omitted] b",
            ),
            (
                r"a ![x](<data:text/plain,y\>\)SECRET>) b",
                "a [Image omitted] b",
            ),
            (
                "a ![x](data:text/plain,((1)) SECRET\nb",
                "a [Image omitted]\nb",
            ),
            (
                "a [x](https://example.com/data:1) b",
                "a [x](https://example.com/data:1) b",
            ),
        ] {
            assert_eq!(shared_text(text), want, "{text}");
        }
    }

    #[test]
    fn a_frozen_reply_omits_local_media_and_hidden_metadata() {
        let target = Target {
            kind: Kind::Message,
            id: "turn#2".into(),
        };
        let snapshot = message_snapshot(&target, "Reply".into(),
            "This reply only. <!-- yoke:needs-answer -->\n\n![private name](yoke-image:ABC.12.0.32)\n\nAttached:\n- /Users/test/file with spaces.txt\n\n![private name](data:image/png;base64,YWJj)".into(),
        ).unwrap();
        assert_eq!(snapshot.id, "turn#2");
        assert_eq!(
            snapshot.text,
            "This reply only. \n\n[Image omitted]\n\n[Attachment omitted]"
        );
    }

    #[test]
    fn a_text_share_keeps_typed_links_and_paths_but_drops_unclosed_ticket_blocks() {
        let text = "Read https://example.test/guide and /tmp/private.txt.\n\n<!-- yoke:ticket\nInternal context";
        assert_eq!(
            shared_text(text),
            "Read https://example.test/guide and /tmp/private.txt."
        );
    }

    #[test]
    fn a_marker_that_taking_another_out_makes_goes_too() {
        assert_eq!(
            shared_text("Hi <!-- <!-- yoke:a -->yoke:secret --> there"),
            "Hi  there"
        );
        // Nested deeper than it looks again for: cut at the marker still there, so only the
        // openings before it are left.
        let deep = format!(
            "Hi {}<!-- yoke:a -->{} there",
            "<!-- ".repeat(6),
            "yoke:b -->".repeat(6)
        );
        assert_eq!(shared_text(&deep), "Hi <!-- <!--");
    }
}
