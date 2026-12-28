//! Files that hold several projects at once: which part of each is one project's, and taking that
//! part out of the original once the image has it. Also the files that belong to one project but
//! are named by something else, a message's id say.

use super::{named, there, under, Roots, Source};
use crate::guest::{FILE, MORE, UNOPENED, UNREADABLE};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

/// How a shared file says whose each part of it is.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Shape {
    /// A line per record, each with its `project`.
    Lines,
    /// The same, with a preview's id, which starts with its project's.
    Previews,
    /// A line per command from the phone. An answer names only the ask.
    Phone,
    /// A line per event of the node, numbered.
    Node,
    /// The checklist: items by id, and the changes made to them.
    Checklist,
    /// `{"actions": [{"project": …}]}`
    Actions,
    /// An object with a project's part under its id.
    ByProject,
    /// `{"projects": {…}}`, with a project's part under its id.
    Projects,
    /// An object of records by their own ids, each with its `project`.
    Records,
    /// `[{"project": …}]`
    List,
    /// Messages waiting for an agent, and the last ticket each agent got.
    Waiting,
    /// What a person wrote in a project they joined and its host hasn't yet.
    Unsent,
}

/// What says that something is the project's.
#[derive(Debug, Default, PartialEq)]
struct Ids {
    project: String,
    /// Its room on its server: the node knows a joined project by it.
    room: Option<String>,
    /// For what wasn't sent, that room and those its host moved it from.
    rooms: BTreeSet<String>,
    /// The messages and reviews an agent answers in a file named by their id, and such files' names.
    replies: BTreeSet<String>,
    /// What was asked of the person, by the id the phone answers with.
    asks: BTreeSet<String>,
    /// Its agents on this Mac's node.
    agents: BTreeSet<String>,
}

impl Ids {
    fn project(&self, id: &Value) -> bool {
        id.as_str()
            .is_some_and(|id| id == self.project || Some(id) == self.room.as_deref())
    }

    /// Whether the file `name` in the replies folder answers one of its messages: `<id>.md`,
    /// `<id>.<n>.md`, or a name of the agent's own that its thread has.
    fn reply(&self, name: &str) -> bool {
        let id = name.split('.').next().unwrap_or(name);
        self.replies.contains(id) || self.replies.contains(name)
    }
}

fn has(ids: &BTreeSet<String>, id: &Value) -> bool {
    id.as_str().is_some_and(|id| ids.contains(id))
}

/// The part of a shared file that is one project's.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Cut {
    shape: Shape,
    ids: Arc<Ids>,
}

/// A shared file in two: the project's part, empty when it has none, and all the rest.
#[derive(Debug, PartialEq)]
pub(super) struct Split {
    pub mine: Vec<u8>,
    pub rest: Vec<u8>,
}

impl Cut {
    /// The project's part of the shared file `from`, and the rest of it. Reading it as one file and
    /// not through a link, as a whole file is copied.
    pub fn of(&self, from: &Path) -> Result<Split, String> {
        self.split(&read(from)?)
            .map_err(|e| format!("couldn't read {}: {e}", from.display()))
    }

    fn split(&self, bytes: &[u8]) -> Result<Split, String> {
        if matches!(
            self.shape,
            Shape::Lines | Shape::Previews | Shape::Phone | Shape::Node
        ) {
            return Ok(self.lines(bytes));
        }
        let mut rest: Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        let Some(mine) = self.document(&mut rest) else {
            return Ok(Split {
                mine: Vec::new(),
                rest: bytes.into(),
            });
        };
        let text = |v: &Value| serde_json::to_vec_pretty(v).map_err(|e| e.to_string());
        Ok(Split {
            mine: text(&mine)?,
            rest: text(&rest)?,
        })
    }

    fn lines(&self, bytes: &[u8]) -> Split {
        let (mut mine, mut rest) = (Vec::new(), Vec::new());
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            let read = serde_json::from_slice::<Value>(line).ok();
            let ours = match &read {
                Some(v) => self.owns(v),
                // Cut short by a kill, it goes with the project its whole fields name.
                None => begun(line).is_some_and(|v| self.owns(&v) && !self.names_another(&v)),
            };
            if !ours {
                rest.extend_from_slice(line);
                continue;
            }
            mine.extend_from_slice(line);
            // The node numbers its next event after the last one here, and a client asks for those
            // after a number it has.
            if let (Shape::Node, Some(v)) = (self.shape, read) {
                let left = json!({"seq": v["seq"], "at": v["at"], "ev": {}});
                rest.extend_from_slice(format!("{left}\n").as_bytes());
            }
        }
        Split { mine, rest }
    }

    fn owns(&self, line: &Value) -> bool {
        let ids = &self.ids;
        match self.shape {
            Shape::Phone => {
                ids.project(&line["project"])
                    || ids.project(&line["command"]["project"])
                    || ids.project(&line["undo"]["project"])
                    || has(&ids.asks, &line["command"]["ask"])
            }
            Shape::Node => {
                let ev = &line["ev"];
                match ev["project"].is_string() {
                    true => ids.project(&ev["project"]),
                    false => {
                        has(&ids.agents, &ev["agent"])
                            || ev["kind"] == "reply"
                                && ev["file"].as_str().is_some_and(|f| ids.reply(f))
                    }
                }
            }
            _ => self.is_ours(&line["project"]),
        }
    }

    /// Whether what a record has as its `project` is this one.
    fn is_ours(&self, id: &Value) -> bool {
        match self.shape {
            Shape::Previews => {
                crate::site_deploy::project_of(id.as_str().unwrap_or_default()) == self.ids.project
            }
            _ => self.ids.project(id),
        }
    }

    /// Whether any `project` in `v`, however deep, is another one: a record written straight onto
    /// one cut short can read as a part of it.
    fn names_another(&self, v: &Value) -> bool {
        match v {
            Value::Object(o) => o.iter().any(|(k, v)| {
                k == "project" && v.is_string() && !self.is_ours(v) || self.names_another(v)
            }),
            Value::Array(a) => a.iter().any(|v| self.names_another(v)),
            _ => false,
        }
    }

    /// Takes the project's part out of `all`, in the shape of the whole.
    fn document(&self, all: &mut Value) -> Option<Value> {
        let ids = &self.ids;
        let project = ids.project.as_str();
        match self.shape {
            Shape::Checklist => {
                let items = all.get_mut("items")?.as_object_mut()?;
                let ours: Vec<String> = (items.iter())
                    .filter(|(_, i)| ids.project(&i["project"]))
                    .map(|(id, _)| id.clone())
                    .collect();
                let items: serde_json::Map<_, _> = (ours.iter())
                    .filter_map(|id| items.remove_entry(id))
                    .collect();
                let changes = take(all.get_mut("changes"), |c| {
                    c["id"].as_str().is_some_and(|id| items.contains_key(id))
                });
                (!items.is_empty()).then(|| json!({"items": items, "changes": changes}))
            }
            Shape::Actions => {
                let actions = take(all.get_mut("actions"), |a| ids.project(&a["project"]));
                (!actions.is_empty()).then(|| json!({ "actions": actions }))
            }
            Shape::ByProject => {
                let part = all.as_object_mut()?.remove(project)?;
                Some(json!({ project: part }))
            }
            Shape::Projects => {
                let part = all.get_mut("projects")?.as_object_mut()?.remove(project)?;
                Some(json!({"projects": { project: part }}))
            }
            Shape::Records => {
                let records = all.as_object_mut()?;
                let ours: Vec<String> = (records.iter())
                    .filter(|(_, r)| ids.project(&r["project"]))
                    .map(|(id, _)| id.clone())
                    .collect();
                let records: serde_json::Map<_, _> = (ours.iter())
                    .filter_map(|id| records.remove_entry(id))
                    .collect();
                (!records.is_empty()).then(|| records.into())
            }
            Shape::List => {
                let ours = take(Some(all), |r| ids.project(&r["project"]));
                (!ours.is_empty()).then(|| ours.into())
            }
            Shape::Waiting => {
                let entries = take(all.get_mut("entries"), |e| ids.project(&e["project"]));
                let last = take(all.get_mut("last"), |l| ids.project(&l[0]));
                (!entries.is_empty() || !last.is_empty())
                    .then(|| json!({"last": last, "entries": entries}))
            }
            Shape::Unsent => {
                if !has(&ids.rooms, &all["room"]) {
                    return None;
                }
                let unsent = take(all.get_mut("outbox"), |_| true);
                (!unsent.is_empty()).then(|| json!({"room": ids.room, "outbox": unsent}))
            }
            Shape::Lines | Shape::Previews | Shape::Phone | Shape::Node => None,
        }
    }
}

/// Takes those of `list` that are `ours` out of it, in order.
fn take(list: Option<&mut Value>, ours: impl Fn(&Value) -> bool) -> Vec<Value> {
    let Some(list) = list.and_then(Value::as_array_mut) else {
        return Vec::new();
    };
    let (mine, rest) = std::mem::take(list).into_iter().partition(ours);
    *list = rest;
    mine
}

/// The whole fields of a JSON object that stops partway. None of one that is anything else, as when
/// the next record was written straight onto it: whose that line is can't be told.
fn begun(line: &[u8]) -> Option<Value> {
    // The node ends such a line when it next starts.
    let line = line.strip_suffix(b"\n").unwrap_or(line);
    if !serde_json::from_slice::<Value>(line).is_err_and(|e| e.is_eof()) {
        return None;
    }
    // Another record's start, inside what was the value this one stopped at. A quote within a
    // string has a backslash before it, so no text looks like one.
    let start = &line[..=line.iter().position(|b| *b == b':')?];
    if line.windows(start.len()).filter(|w| *w == start).count() > 1 {
        return None;
    }
    // The last two places it could have ended, with what would close it there. The very last can be
    // after a field's name.
    let (mut open, mut ends) = (Vec::new(), [None, None]);
    let (mut text, mut escaped) = (false, false);
    for (i, b) in line.iter().enumerate() {
        let end = match (text, *b) {
            (true, _) if escaped => {
                escaped = false;
                continue;
            }
            (true, b'\\') => {
                escaped = true;
                continue;
            }
            (_, b'"') => {
                text = !text;
                (!text).then_some(i + 1)
            }
            (true, _) => None,
            (false, b'{' | b'[') => {
                open.push(if *b == b'{' { b'}' } else { b']' });
                Some(i + 1)
            }
            (false, b'}' | b']') => {
                open.pop();
                Some(i + 1)
            }
            (false, b',') => Some(i),
            _ => None,
        };
        if let Some(end) = end {
            ends = [Some((end, open.clone())), ends[0].take()];
        }
    }
    ends.into_iter().flatten().find_map(|(end, open)| {
        let whole: Vec<u8> = (line[..end].iter().chain(open.iter().rev()))
            .copied()
            .collect();
        serde_json::from_slice(&whole).ok()
    })
}

fn read(from: &Path) -> Result<Vec<u8>, String> {
    let failed = |e| format!("couldn't read {}: {e}", from.display());
    match (std::fs::symlink_metadata(from).map_err(failed)?).is_file() {
        true => std::fs::read(from).map_err(failed),
        false => Err(format!("{} isn't a file or a folder", from.display())),
    }
}

/// The names in the folder `path` of `root`, in order; none when it isn't there. A link on the way
/// is refused, as [`under`] does.
fn names(root: &Path, path: &str) -> Result<Vec<String>, String> {
    let inside = under(root, "", [format!("{path}/x")])?.remove(0);
    let dir = inside.from.parent().expect("in a folder");
    if !there(dir)? {
        return Ok(Vec::new());
    }
    let failed = |e| format!("couldn't read {}: {e}", dir.display());
    let mut names = Vec::new();
    for e in std::fs::read_dir(dir).map_err(failed)? {
        // Yoke gives no file a name that isn't text.
        names.extend(e.map_err(failed)?.file_name().into_string());
    }
    names.sort();
    Ok(names)
}

/// The JSON in `path` of `root`, null when it isn't there. One that doesn't read is an error: what it
/// says is the project's would be left behind without a word.
fn document(root: &Path, path: &str) -> Result<Value, String> {
    let at = root.join(path);
    match there(&at)? {
        true => serde_json::from_slice(&read(&at)?)
            .map_err(|e| format!("couldn't read {}: {e}", at.display())),
        false => Ok(Value::Null),
    }
}

/// Every line of `path` in `root` that reads.
fn records(root: &Path, path: &str) -> Result<Vec<Value>, String> {
    let at = root.join(path);
    if !there(&at)? {
        return Ok(Vec::new());
    }
    Ok((read(&at)?.split(|b| *b == b'\n'))
        .filter_map(|l| serde_json::from_slice(l).ok())
        .collect())
}

fn strings<'a>(all: impl IntoIterator<Item = &'a Value>) -> Vec<String> {
    (all.into_iter())
        .filter_map(|v| v.as_str().map(String::from))
        .collect()
}

/// Where a picture a message names is kept: sketches in Yoke's folder, the rest in the Mac's folder
/// for temporary files, straight in it or in one of these.
const PICTURES: [&str; 3] = ["yoke-shots", "yoke-images", "yoke-clips"];

/// The project's part of every shared file, and its files that aren't named by it. Whose a reply is
/// comes from the project's thread and its reviews, so list these while both are still in place.
///
/// A record that can't be tied to exactly one project stays where it is and goes into no image: a
/// review from before they named one, its reviewer's answer, an answer from the phone to something no
/// longer known, a picture from a swarm two projects share, a line cut short before it says whose it
/// is or with another written onto it, and a file set aside as unreadable that doesn't have its id.
pub(super) fn sources(
    roots: &Roots,
    project: &str,
    room: Option<&str>,
) -> Result<Vec<Source>, String> {
    let mut ids = Ids {
        project: project.into(),
        room: room.map(String::from),
        ..Ids::default()
    };
    let mut app: Vec<String> = Vec::new();

    // The file names its messages have: a picture's says which it is, wherever the message has it.
    let mut named_there = BTreeSet::new();
    let thread = roots.app.join(format!("threads/{project}.jsonl"));
    if there(&thread)? {
        for line in read(&thread)?.split(|b| *b == b'\n') {
            if let Ok(e) = serde_json::from_slice::<Value>(line) {
                ids.replies.extend(strings([&e["id"], &e["file"]]));
            }
            let word = |b: &u8| b.is_ascii_alphanumeric() || b"._-".contains(b);
            named_there.extend(
                (line.split(|b| !word(b)))
                    .filter(|w| w.len() > 26)
                    .map(|w| String::from_utf8_lossy(w).trim_end_matches('.').to_string()),
            );
        }
    }

    for name in names(roots.app, "reply-reviews")? {
        let path = format!("reply-reviews/{name}");
        if !name.ends_with(".json") {
            // What a stopped write or Finder left beside them. A write can stop before the project's id,
            // but is named after its review, which is listed before it.
            let bytes = read(&roots.app.join(&path))?;
            let left: Option<Value> = serde_json::from_slice(&bytes)
                .ok()
                .or_else(|| begun(&bytes));
            let review = name
                .split_once(".json.")
                .map(|(id, _)| format!("reply-reviews/{id}.json"));
            let ours = match left.as_ref().map(|l| &l["project"]) {
                Some(p) if p.is_string() => ids.project(p),
                _ => review.is_some_and(|r| app.contains(&r)),
            };
            if ours {
                app.push(path);
            }
            continue;
        }
        let review = document(roots.app, &path)?;
        if ids.project(&review["project"]) {
            ids.replies
                .extend(strings([&review["id"], &review["earlier"]]));
            app.push(path);
        }
    }
    // A quick handoff's record, `<message id>.json`, and what a stopped write of it left.
    let records_of = names(roots.app, "front-line")?;
    for name in records_of.iter().filter(|n| n.ends_with(".json")) {
        // One of a message in the thread is the project's whether or not it reads.
        if !ids.reply(name) {
            let record = document(roots.app, &format!("front-line/{name}"))?;
            if ids.project(&record["scope"]["project"]) {
                ids.replies
                    .extend(name.strip_suffix(".json").map(String::from));
            }
        }
    }
    app.extend(
        (records_of.iter())
            .filter(|n| !n.ends_with(".lock") && ids.reply(n))
            .map(|n| format!("front-line/{n}")),
    );

    // Set aside as it didn't read, so its parts can't be told apart. Yoke reads it no more, so it
    // goes whole with the first of its projects that moves.
    let id = format!("\"{project}\"");
    for name in names(roots.app, ".")? {
        if [crate::jobs::ASIDE, crate::lead_audit::ASIDE]
            .iter()
            .any(|a| name.starts_with(a))
        {
            let bytes = read(&roots.app.join(&name))?;
            if bytes.windows(id.len()).any(|w| w == id.as_bytes()) {
                app.push(name);
            }
        }
    }

    let review = &document(roots.app, "unblock-reviews.json")?["projects"][project];
    let retired = review["retired"].as_array().into_iter().flatten();
    ids.replies.extend(strings(
        retired.map(|r| &r["id"]).chain([&review["pending"]]),
    ));

    let screens = records(roots.app, "prompt-screens.jsonl")?;
    let of = |s: &&Value| ids.project(&s["project"]);
    ids.asks
        .extend(strings(screens.iter().filter(of).map(|s| &s["id"])));
    let control = document(roots.app, "control.json")?;
    let announced = control["announced"].as_array().into_iter().flatten();
    ids.asks.extend(strings(
        announced.filter(|a| ids.project(&a[1])).map(|a| &a[0]),
    ));

    // An answered task is asked about no more, but stays on the checklist.
    let checklist = document(roots.app, "hands.json")?;
    let items = checklist["items"].as_object().into_iter().flatten();
    let task = format!("task/{project}/");
    ids.asks.extend(
        items
            .filter_map(|(_, i)| i["source"].as_str()?.strip_prefix(&task))
            .map(|bead| crate::asks::task_ask(project, bead, "").id),
    );

    let agents = document(roots.yoke, "yoked/agents/agents.json")?;
    let agents = agents.as_object().into_iter().flatten();
    ids.agents = agents
        .filter(|(_, a)| ids.project(&a["project"]))
        .map(|(id, _)| id.clone())
        .collect();

    let mut yoke: Vec<String> = Vec::new();
    for id in &ids.agents {
        named(id)?;
        yoke.push(format!("yoked/agents/{id}/output.log"));
        yoke.push(format!("yoked/agents/{id}/system-prompt.txt"));
    }
    for folder in ["replies", "replies/shown", "replies/late"] {
        for name in names(roots.yoke, folder)? {
            let file = name.strip_suffix(".msg").unwrap_or(&name);
            let note = roots.yoke.join(folder).join(format!("{file}.msg"));
            // Beside a reply, the message it was shown under, when its name doesn't say.
            let of = match !ids.reply(file) && there(&note)? {
                true => {
                    let note = read(&note)?;
                    let id = String::from_utf8_lossy(&note);
                    id.trim().trim_start_matches("msg-").to_string()
                }
                false => String::new(),
            };
            if ids.reply(file) || ids.replies.contains(&of) {
                ids.replies.insert(file.into());
                yoke.push(format!("{folder}/{name}"));
            }
        }
    }

    // The words an agent takes a quick handoff by, `<message id>.<n>.md`, with a dot first while it is
    // being written.
    let mut handoffs = vec!["handoffs/withdrawn".to_string()];
    for folder in ["handoffs/waiting", "handoffs/taken"] {
        // No agent's name starts with a dot. Finder's file does.
        let agents = names(roots.yoke, folder)?.into_iter();
        handoffs.extend((agents.filter(|a| !a.starts_with('.'))).map(|a| format!("{folder}/{a}")));
    }
    for folder in handoffs {
        for name in names(roots.yoke, &folder)? {
            if ids.reply(name.strip_prefix('.').unwrap_or(&name)) {
                yoke.push(format!("{folder}/{name}"));
            }
        }
    }

    // The newest picture of each agent's work, with a line of words, by its swarm's name on the Mac the
    // swarm is on. One swarm can work on two projects, and then a picture doesn't say which it is of.
    let projects = document(roots.app, "projects.json")?;
    let swarms = projects["projects"].as_array().into_iter().flatten();
    let (own, others): (Vec<_>, Vec<_>) = swarms.partition(|p| ids.project(&p["id"]));
    if let Some(swarm) = own.first().map(|p| &p["kitchen"]) {
        let name = swarm["name"].as_str().unwrap_or_default();
        let here = swarm["host"] == crate::store::LOCAL;
        let shared = others.iter().any(|p| p["kitchen"] == *swarm);
        if here && !shared && !name.is_empty() && !name.starts_with('.') && !name.contains('/') {
            yoke.push(format!("progress/{name}"));
        }
    }

    for preview in names(roots.app, "thumbnails")? {
        if crate::site_deploy::project_of(&preview) == project {
            app.push(format!("thumbnails/{preview}"));
        }
    }
    for name in names(roots.app, "sketches")? {
        // The drawing beside its picture, which is the one the message names.
        let picture = name.replace(".excalidraw", ".png");
        if name.starts_with("Sketch-") && named_there.contains(&picture) {
            app.push(format!("sketches/{name}"));
        }
    }
    let mut temp: Vec<String> = Vec::new();
    for name in names(roots.temp, ".")? {
        if name.starts_with("yoke-") && named_there.contains(&name) {
            temp.push(name);
        }
    }
    for folder in PICTURES {
        for name in names(roots.temp, folder)? {
            if named_there.contains(&name) {
                temp.push(format!("{folder}/{name}"));
            }
        }
    }

    let mut all = under(roots.app, "app", app)?;
    all.extend(under(roots.yoke, "yoke", yoke)?);
    all.extend(under(roots.temp, "temp", temp)?);

    let ids = Arc::new(ids);
    let mut cut = |root: &Path, name: &str, path: String, shape| {
        for mut s in under(root, name, [path])? {
            s.cut = Some(Cut {
                shape,
                ids: ids.clone(),
            });
            all.push(s);
        }
        Ok::<_, String>(())
    };
    for (path, shape) in [
        // Before the screens and the checklist: they say whose what it answers was.
        ("phone-actions.jsonl", Shape::Phone),
        ("prompt-screens.jsonl", Shape::Lines),
        ("readings.jsonl", Shape::Lines),
        ("room-owner-actions.jsonl", Shape::Lines),
        ("jobs.jsonl", Shape::Lines),
        ("deploys.jsonl", Shape::Previews),
        // Who each link is for, as the person put it.
        ("deploy-access.jsonl", Shape::Previews),
        ("hands.json", Shape::Checklist),
        ("project-actions.json", Shape::Actions),
        ("informed-notices.json", Shape::ByProject),
        ("jobs.json", Shape::ByProject),
        ("waiting-messages.json", Shape::Waiting),
        ("lead-audits.json", Shape::ByProject),
        ("prompt-routes.json", Shape::Records),
        // What a link not sent yet will show, with its key.
        ("item-shares.json", Shape::List),
    ] {
        cut(roots.app, "app", path.into(), shape)?;
    }
    for day in names(roots.yoke, "yoked/log")? {
        if day.ends_with(".jsonl") {
            cut(roots.yoke, "yoke", format!("yoked/log/{day}"), Shape::Node)?;
        }
    }
    // Last: it says whose some of the replies in the node's log are.
    cut(
        roots.app,
        "app",
        "unblock-reviews.json".into(),
        Shape::Projects,
    )?;
    Ok(all)
}

/// What a person wrote and hasn't sent in the project they joined as `room`, from every file a joined
/// project is kept in: the first one's, each further one's, and the older copies set aside. A file's
/// name doesn't say whose it is, as a project its host moved stays in the one named for its earlier
/// room. A copy from before the move names that room itself, but has the project's key.
pub(super) fn unsent(roots: &Roots, project: &str, room: &str) -> Result<Vec<Source>, String> {
    let mut paths = vec![FILE.to_string()];
    for folder in [MORE, UNOPENED] {
        let names = names(roots.app, folder)?.into_iter();
        paths.extend(
            (names.filter(|n| n.ends_with(".json"))).map(|name| format!("{folder}/{name}")),
        );
    }
    let mut saved = Vec::new();
    for path in &paths {
        saved.push(document(roots.app, path)?);
    }
    // One set aside as it couldn't be opened may not read at all. It names no project then.
    if let Ok(copy) = document(roots.app, UNREADABLE) {
        paths.push(UNREADABLE.to_string());
        saved.push(copy);
    }
    let keys: BTreeSet<&str> = (saved.iter())
        .filter(|s| s["room"] == room)
        .filter_map(|s| s["key"].as_str().filter(|k| !k.is_empty()))
        .collect();
    // Its rooms and not its keys: what is listed can be printed.
    let earlier = (saved.iter()).filter(|s| s["key"].as_str().is_some_and(|k| keys.contains(k)));
    let mut rooms = BTreeSet::from([room.to_string()]);
    rooms.extend(strings(earlier.map(|s| &s["room"])));

    let ids = Arc::new(Ids {
        project: project.into(),
        room: Some(room.into()),
        rooms,
        ..Ids::default()
    });
    let mut all = under(roots.app, "app", paths)?;
    for s in &mut all {
        // The account's image has these for each project they joined.
        let path = s.to.strip_prefix("app").expect("listed in it");
        s.to = match path == Path::new(FILE) {
            true => Path::new("app/guest").join(format!("{room}.json")),
            false => Path::new("app/guest").join(room).join(path),
        };
        s.cut = Some(Cut {
            shape: Shape::Unsent,
            ids: ids.clone(),
        });
    }
    Ok(all)
}
