//! Read a project's beads with `bd`, in the project folder, on its kitchen's
//! host (over ssh for a remote project). The board writes a card's priority, and
//! through `write` a rename, a comment, a move, a label or an epic's rank; a bead's description is never edited.

use crate::bridge::{BridgeError, KitchenBridge, Result, CALL_TIMEOUT};
use crate::project_tasks;
use crate::said::{self, Said};
use crate::storage::{self, Change, TaskStore};
use crate::store::Project;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dep {
    /// The bead this one depends on (`bd list` shape).
    #[serde(default)]
    pub depends_on_id: String,
    /// `blocks`, `parent-child`, `related`, …
    #[serde(default, rename = "type")]
    pub dep_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bead {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub issue_type: String,
    #[serde(default)]
    pub priority: Option<i64>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub dependencies: Vec<Dep>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub closed_at: Option<String>,
    /// How many comments bd's list counted; comments don't change `updated_at`. Stays on this
    /// Mac: nothing serializes it.
    #[serde(default, skip_serializing)]
    pub comment_count: Option<u64>,
    /// Who created it, as bd recorded them: a person or an agent.
    #[serde(default)]
    pub created_by: Option<String>,
    /// What the closer wrote when closing it (bd `close_reason`): for most shipped work, the
    /// pull request or release it went out in. Stays on this Mac: room frames leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_reason: Option<String>,
    /// When bd stops hiding it from `bd ready` (`bd update ID --defer DATE`): until then the
    /// claim command can't take it, though it stays open. bd writes an RFC 3339 time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defer_until: Option<String>,
    /// An epic's place in the Epics column, 1 at the top, from `metadata.rank`
    /// (`bd update ID --set-metadata rank=N`); none until someone orders it.
    #[serde(
        default,
        rename(deserialize = "metadata"),
        deserialize_with = "rank_in_metadata"
    )]
    pub rank: Option<u32>,
}

/// `rank` out of a bead's metadata: an object, or (older bd) a JSON string
/// holding one. Anything but a whole number from 1 up reads as unranked.
fn rank_in_metadata<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<u32>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    let v = match v {
        serde_json::Value::String(s) => serde_json::from_str(&s).unwrap_or_default(),
        v => v,
    };
    Ok(v.get("rank")
        .and_then(|r| {
            r.as_u64()
                .or_else(|| r.as_str().and_then(|s| s.trim().parse().ok()))
        })
        .and_then(|r| u32::try_from(r).ok())
        .filter(|r| *r >= 1))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Comment {
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BeadDetail {
    pub bead: Bead,
    pub comments: Vec<Comment>,
}

/// Each project's latest bead list.
pub(crate) type ListCache = std::collections::HashMap<String, CachedList>;

/// The latest list of each project whose store has no `store_key` (on another Mac, or on a Dolt
/// server), for [`held`] alone: nothing tells whether such a list is still current.
pub(crate) type UnkeyedLists = std::collections::HashMap<String, (std::time::Instant, Vec<Bead>)>;

pub(crate) struct CachedList {
    /// The `store_key` the list was read at.
    key: Vec<u8>,
    /// `writes_to` the project's folder when its read started.
    writes: OwnWrites,
    /// When its bd run started: a list from an earlier run never replaces it.
    started: std::time::Instant,
    read: std::time::Instant,
    version: String,
    beads: Vec<Bead>,
}

/// How long a list goes on being shown (`recent`, `list_since`) after someone other than this app changed the store. Agents
/// write every few seconds, and a full list takes bd 20 s or more on a busy Mac, so reading it
/// again after each of their writes kept the store's lock busy for everyone. A write of this
/// app's own ends it at once (`wrote`), so the window never shows a change it made undone.
pub(crate) const LIST_GAP: Duration = Duration::from_secs(30);

/// A folder and how many writes of this app's own to its store have ended. A list read at one is
/// never reused at another, whether Yoke wrote since or the project's folder changed.
type OwnWrites = (std::path::PathBuf, u64);

/// This app's own writes to each folder's store, counted as each one ends.
static WRITES: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, u64>>,
> = std::sync::LazyLock::new(Default::default);

/// Says this app may have written to the store in `folder`, so no list read before now answers
/// the next read.
pub(crate) fn wrote(folder: &std::path::Path) {
    let mut writes = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    *writes.entry(folder.to_path_buf()).or_default() += 1;
}

fn writes_to(folder: &std::path::Path) -> OwnWrites {
    let writes = WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let count = writes.get(folder).copied().unwrap_or_default();
    (folder.to_path_buf(), count)
}

/// Every bead in the project, closed ones included. A local project whose bd store hasn't
/// changed since the last read gets that read again without running `bd` (~0.9 CPU-s a run). For
/// a read that decides what to write; one that only shows the tasks uses [`recent`], and a
/// background look nobody waits on [`list_in_turn`].
pub fn list(b: &KitchenBridge, project: &Project) -> Result<Vec<Bead>> {
    list_within(b, project, READ_TIMEOUT)
}

/// [`list`] for a background look: a list running since before the latest write finishes first, so
/// the two don't wait on the store's lock together. [`list`] shares one from after it.
pub fn list_in_turn(b: &KitchenBridge, project: &Project) -> Result<Vec<Bead>> {
    let runs = b.bead_list_runs.lock().unwrap_or_else(|e| e.into_inner());
    let running = runs.get(&project.id).cloned();
    drop(runs);
    let folder = std::path::Path::new(&project.folder);
    if let Some(run) = running {
        let shared = run.key.is_some() && run.key == store_key(folder);
        if !shared || run.writes != writes_to(folder) {
            let _ = run.wait(READ_TIMEOUT);
        }
    }
    list(b, project)
}

/// [`list`] for showing: when only others changed the store, the last list, for up to `LIST_GAP`.
pub fn recent(b: &KitchenBridge, project: &Project, timeout: Duration) -> Result<Vec<Bead>> {
    Ok(list_since_within(b, project, None, timeout, true)?
        .1
        .unwrap_or_default())
}

/// The last list Yoke read of `project`, however old, without waiting for `bd`: the Board keeps it
/// near current while the project is open. None until one is read, and for a project whose tasks
/// aren't in a bd store. With whether the store is known to be as it was when the list was read.
pub(crate) fn held(b: &KitchenBridge, project: &Project) -> Option<(Vec<Bead>, bool)> {
    let list = held_since(b, project, None)?;
    Some((list.beads?, list.current))
}

/// The list [`held`] gives, unless it is the one read at `known`: then `beads` is none.
pub(crate) struct HeldList {
    pub beads: Option<Vec<Bead>>,
    /// The store is known to be as it was when the list was read.
    pub current: bool,
    pub read: std::time::Instant,
}

pub(crate) fn held_since(
    b: &KitchenBridge,
    project: &Project,
    known: Option<std::time::Instant>,
) -> Option<HeldList> {
    let list = |beads: &Vec<Bead>, current, read| HeldList {
        beads: (known != Some(read)).then(|| beads.clone()),
        current,
        read,
    };
    // A project moved to another task store leaves its last bd list behind.
    if !matches!(TaskStore::for_project(b.store(), &project.id), Ok(None)) {
        return None;
    }
    let folder = std::path::Path::new(&project.folder);
    let key = project.is_local().then(|| store_key(folder)).flatten();
    let Some(key) = key else {
        let lists = b.unkeyed_lists.lock().unwrap_or_else(|e| e.into_inner());
        return (lists.get(&project.id)).map(|(read, beads)| list(beads, false, *read));
    };
    let lists = b.bead_lists.lock().unwrap_or_else(|e| e.into_inner());
    (lists.get(&project.id)).map(|c| list(&c.beads, c.key == key, c.read))
}

/// The tracker decides readiness, including deferrals and dependency state.
pub(crate) fn ready_work(b: &KitchenBridge, project: &Project) -> Result<Vec<Bead>> {
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        return Ok(ready_among(&store.list()?));
    }
    let ready = parse_list(&bd(
        b,
        project,
        &[
            "ready",
            "--json",
            "--unassigned",
            "--exclude-label",
            "retro",
            "--limit",
            "0",
        ],
    )?)?;
    // The one-reading hold may sit on a parent alone, an epic or a task with child tasks, and
    // such a parent is often assigned or in progress, so not in the ready list. Nor is a child
    // that is blocked or in progress. So read every open bead.
    if ready.is_empty() {
        return Ok(ready);
    }
    let open = parse_list(&bd(b, project, &["list", "--json", "--limit", "0"])?)?;
    Ok(without_held(ready, &open))
}

/// The ready work in a tracker that doesn't say itself what is ready.
fn ready_among(tasks: &[Bead]) -> Vec<Bead> {
    let blocked = blocked_tasks(tasks);
    tasks
        .iter()
        .filter(|t| {
            t.status == "open"
                && t.issue_type != "epic"
                && t.assignee.as_deref().is_none_or(str::is_empty)
                && !t.labels.iter().any(|l| l == "retro" || l == "needs-you")
                && !blocked.contains(&t.id)
                && clear_to_take(t, tasks)
        })
        .cloned()
        .collect()
}

/// `ready` without the tasks that aren't `clear_to_take`, looked up in `open` and in `ready`
/// itself.
fn without_held(ready: Vec<Bead>, open: &[Bead]) -> Vec<Bead> {
    let lookup: Vec<Bead> = open.iter().chain(&ready).cloned().collect();
    ready
        .into_iter()
        .filter(|t| clear_to_take(t, &lookup))
        .collect()
}

fn blocked_tasks(tasks: &[Bead]) -> std::collections::BTreeSet<String> {
    let open: std::collections::HashSet<_> = tasks
        .iter()
        .filter(|t| t.status != "closed")
        .map(|t| &t.id)
        .collect();
    tasks
        .iter()
        .filter(|t| {
            t.status == "blocked"
                || t.dependencies
                    .iter()
                    .any(|d| d.dep_type == "blocks" && open.contains(&d.depends_on_id))
        })
        .map(|t| t.id.clone())
        .collect()
}

/// Use the tracker's dependency rules, including blockers outside this project.
pub(crate) fn blocked_ids(
    b: &KitchenBridge,
    project: &Project,
) -> Result<std::collections::BTreeSet<String>> {
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        return Ok(blocked_tasks(&store.list()?));
    }
    Ok(parse_list(&bd_read(b, project, &["blocked", "--json"])?)?
        .into_iter()
        .map(|bead| bead.id)
        .collect())
}

/// Transfer the retired agent's unfinished tasks on the project's tracker.
pub(crate) fn transfer_tasks(
    b: &KitchenBridge,
    project: &Project,
    from: &str,
    to: &str,
    before_write: impl FnOnce() -> Result<()>,
) -> Result<Vec<String>> {
    reaching(b, |moved| {
        transfer_tasks_with(b, project, from, to, before_write, moved)
    })
}

fn transfer_tasks_with(
    b: &KitchenBridge,
    project: &Project,
    from: &str,
    to: &str,
    before_write: impl FnOnce() -> Result<()>,
    moved: &Moved,
) -> Result<Vec<String>> {
    let remote = TaskStore::for_project(b.store(), &project.id)?;
    if remote.is_none() && !b.has_beads(project)? {
        return Ok(Vec::new());
    }
    let server = match remote {
        Some(_) => None,
        None => moved_to(b, project, moved.servers)?,
    };
    if server.is_some() {
        // bd's copy is what lists the tasks: bring it up to date first.
        (moved.catch_up)(project);
    }
    let who = format!("--assignee={from}");
    let mut tasks: Vec<_> = if let Some(store) = &remote {
        store.list()?
    } else {
        parse_list(&bd_read(
            b,
            project,
            &["list", &who, "--limit", "0", "--json"],
        )?)?
    }
    .into_iter()
    .filter(|task| {
        task.assignee.as_deref() == Some(from)
            && task.status != "closed"
            && task.issue_type != "epic"
    })
    .collect();
    if tasks.is_empty() {
        return Ok(Vec::new());
    }

    let mut args = vec!["update"];
    for task in &tasks {
        check_bead_id(&task.id)?;
        args.push(&task.id);
    }
    let assignee = assignee_arg(to)?;
    let actor = b.host_author().name;
    args.extend([assignee.as_str(), "--actor", actor.as_str()]);
    before_write()?;
    let give = Write::Assignee {
        assignee: to.to_string(),
    };
    if let Some(store) = remote {
        for task in &tasks {
            store.write(&task.id, Change::Edit(&give), &actor)?;
        }
    } else if let Some(server) = server {
        // The copy can be behind the server, so each task goes over only while the server still
        // has it open and with `from`: one someone else took meanwhile stays theirs.
        let mut handed = Vec::new();
        let gave = tasks.iter().try_for_each(|task| {
            if project_tasks::board::hand_over(server.as_ref(), &task.id, from, to)? {
                handed.push(task.id.clone());
            }
            Ok::<_, BridgeError>(())
        });
        // Those given before a refusal stay given: the copy shows them either way.
        moved.settled_each(project, !handed.is_empty(), gave)?;
        tasks.retain(|task| handed.contains(&task.id));
    } else {
        bd(b, project, &args)?;
    }
    // People read the alias; the new agent runs bd, which knows only the canonical id.
    Ok(tasks
        .iter()
        .map(|task| {
            let short = task.id.rsplit('-').next().unwrap_or(&task.id);
            format!("task-{short} (bd id {})", task.id)
        })
        .collect())
}

/// The list's version, and the list itself unless the caller already holds that version
/// (`known`): an unchanged list of a few thousand beads is ~2 MB the window needn't parse
/// again. The version is a hash of bd's answer, so a store change that leaves the answer
/// as it was is still "unchanged", and any change to it is a new version. For showing, as
/// [`recent`] is.
pub fn list_since(
    b: &KitchenBridge,
    project: &Project,
    known: Option<&str>,
) -> Result<(String, Option<Vec<Bead>>)> {
    list_since_within(b, project, known, READ_TIMEOUT, true)
}

/// [`list`], giving up after `timeout` when bd has to run, for a read a send shouldn't wait on.
pub fn list_within(b: &KitchenBridge, project: &Project, timeout: Duration) -> Result<Vec<Bead>> {
    Ok(list_since_within(b, project, None, timeout, false)?
        .1
        .unwrap_or_default())
}

fn list_since_within(
    b: &KitchenBridge,
    project: &Project,
    known: Option<&str>,
    timeout: Duration,
    recent: bool,
) -> Result<(String, Option<Vec<Bead>>)> {
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        let tasks = store.list()?;
        let version = version_of(&serde_json::to_string(&tasks).map_err(std::io::Error::other)?);
        let held = known == Some(version.as_str());
        return Ok((version, (!held).then_some(tasks)));
    }
    // Both taken before bd runs: a write that lands during the run changes the key, and this
    // app's own also the count, so a list from before that write isn't kept as current.
    let folder = std::path::Path::new(&project.folder);
    let writes = writes_to(folder);
    let key = project.is_local().then(|| store_key(folder)).flatten();
    let unkeyed = key.is_none();
    if let Some(key) = &key {
        let cached = b
            .bead_lists
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&project.id)
            .filter(|c| {
                c.key == *key
                    || (recent && c.writes == writes && c.read.elapsed() < b.bead_list_gap)
            })
            .map(|c| {
                let held = known == Some(c.version.as_str());
                (c.version.clone(), (!held).then(|| c.beads.clone()))
            });
        if let Some((version, beads)) = cached {
            return Ok((version, beads));
        }
    }
    let (out, run) = shared_list(b, project, key, writes, timeout, recent)?;
    let beads = parse_list(&out)?;
    let version = version_of(&out);
    let mut lists = b.bead_lists.lock().unwrap_or_else(|e| e.into_inner());
    let newer = (lists.get(&project.id)).is_some_and(|kept| kept.started > run.started);
    match &run.key {
        Some(_) if newer => {}
        Some(key) => {
            lists.insert(
                project.id.clone(),
                CachedList {
                    key: key.clone(),
                    writes: run.writes.clone(),
                    started: run.started,
                    read: std::time::Instant::now(),
                    version: version.clone(),
                    beads: beads.clone(),
                },
            );
        }
        None => {
            lists.remove(&project.id);
        }
    }
    let held = known == Some(version.as_str());
    if unkeyed {
        let mut lists = b.unkeyed_lists.lock().unwrap_or_else(|e| e.into_inner());
        let read = std::time::Instant::now();
        lists.insert(project.id.clone(), (read, beads.clone()));
    }
    Ok((version, (!held).then_some(beads)))
}

/// A `bd list` of one project that every read of it arriving while it runs waits on.
pub(crate) struct ListRun {
    /// The project's store key when the run started. A read with none (a store whose writes can't
    /// be seen) never shares a run.
    key: Option<Vec<u8>>,
    /// `writes_to` the project's folder when the run started.
    writes: OwnWrites,
    started: std::time::Instant,
    answer: std::sync::Mutex<Option<Result<String>>>,
    done: std::sync::Condvar,
}

/// Each project's latest shared `bd list`, by project id: the next read replaces a finished one.
pub(crate) type ListRuns = std::collections::HashMap<String, std::sync::Arc<ListRun>>;

impl ListRun {
    fn new(key: Option<Vec<u8>>, writes: OwnWrites) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            key,
            writes,
            started: std::time::Instant::now(),
            answer: Default::default(),
            done: Default::default(),
        })
    }

    fn finished(&self) -> bool {
        self.answer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    fn finish(&self, answer: Result<String>) {
        *self.answer.lock().unwrap_or_else(|e| e.into_inner()) = Some(answer);
        self.done.notify_all();
    }

    /// Its answer, or a timeout once `timeout` passes first; giving up leaves the run going.
    fn wait(&self, timeout: Duration) -> Result<String> {
        let answer = self.answer.lock().unwrap_or_else(|e| e.into_inner());
        let (answer, _) = self
            .done
            .wait_timeout_while(answer, timeout, |a| a.is_none())
            .unwrap_or_else(|e| e.into_inner());
        answer.clone().unwrap_or_else(|| {
            Err(BridgeError::Timeout(format!(
                "bd list: still running after {} s",
                timeout.as_secs()
            )))
        })
    }
}

/// Gives its run an answer if it is dropped before the run has one, so a run whose thread
/// panicked or never started doesn't leave the project's later reads waiting on it.
struct Settles(std::sync::Arc<ListRun>);

impl Drop for Settles {
    fn drop(&mut self) {
        if !self.0.finished() {
            self.0.finish(Err(BridgeError::Failed(
                "bd list: ended without an answer".into(),
            )));
        }
    }
}

/// bd's answer to `list --json --all --limit 0`, the heaviest read bd serves. For a project on
/// this Mac, reads that come while one runs share its answer instead of each queueing a run on the
/// store's lock. The run has a thread of its own with `READ_TIMEOUT`, so a read with a shorter
/// timeout gives up without ending it for the others. A read runs bd itself when it has no `key`,
/// when a write of this app's own ended since the run started (`writes`), or, unless it is
/// `recent`, when anyone's did (`key` differs). A project on another Mac runs bd for each
/// read, as before. The answer comes with its run, whose key and count are what it may be kept
/// under: this read's own can be newer than the list.
fn shared_list(
    b: &KitchenBridge,
    project: &Project,
    key: Option<Vec<u8>>,
    writes: OwnWrites,
    timeout: Duration,
    recent: bool,
) -> Result<(String, std::sync::Arc<ListRun>)> {
    const ARGS: [&str; 5] = ["list", "--json", "--all", "--limit", "0"];
    if project.kitchen.host != crate::store::LOCAL {
        let run = ListRun::new(key, writes);
        return Ok((bd_within(b, project, &ARGS, timeout)?, run));
    }
    let (run, starts) = {
        let mut runs = b.bead_list_runs.lock().unwrap_or_else(|e| e.into_inner());
        match runs.get(&project.id) {
            Some(run)
                if key.is_some()
                    && (run.key == key || (recent && run.key.is_some()))
                    && run.writes == writes
                    && !run.finished() =>
            {
                (run.clone(), false)
            }
            _ => {
                let run = ListRun::new(key, writes);
                runs.insert(project.id.clone(), run.clone());
                (run, true)
            }
        }
    };
    if starts {
        let settles = Settles(run.clone());
        match bd_argv(project, &ARGS)
            .and_then(|argv| b.detached(&project.kitchen.host, &project.folder, &argv))
        {
            Ok(Some(command)) => {
                // A thread that can't start drops `settles`, which answers the run with an error.
                // one-shot: it ends with the bd run, by `READ_TIMEOUT` at the latest.
                let _ = std::thread::Builder::new()
                    .name("yoke-bd-list".into())
                    .spawn(move || {
                        let answer = command(READ_TIMEOUT).and_then(|o| answer(ARGS[0], o));
                        settles.0.finish(answer);
                    });
            }
            Ok(None) => run.finish(bd_within(b, project, &ARGS, timeout)),
            Err(e) => run.finish(Err(e)),
        }
    }
    let answer = run.wait(timeout);
    if run.finished() {
        let mut runs = b.bead_list_runs.lock().unwrap_or_else(|e| e.into_inner());
        if runs
            .get(&project.id)
            .is_some_and(|r| std::sync::Arc::ptr_eq(r, &run))
        {
            runs.remove(&project.id);
        }
    }
    Ok((answer?, run))
}

/// A version for one answer of `bd list`. Only compared within this run of the app.
fn version_of(out: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    out.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// The `noms` folder of each embedded Dolt database in `<folder>/.beads`, sorted. None unless
/// its metadata.json says the store is embedded and nothing points bd elsewhere.
pub(crate) fn embedded_stores(folder: &std::path::Path) -> Option<Vec<std::path::PathBuf>> {
    use std::fs;
    let beads = folder.join(".beads");
    if beads.join("redirect").exists()
        || std::env::vars_os().any(|(k, _)| {
            let k = k.to_string_lossy();
            k == "BEADS_DIR" || k.starts_with("BEADS_DOLT")
        })
    {
        return None;
    }
    // A store moved to server mode can leave its old embedded folder behind.
    let metadata: serde_json::Value =
        serde_json::from_slice(&fs::read(beads.join("metadata.json")).ok()?).ok()?;
    if metadata.get("dolt_mode")?.as_str()? != "embedded" {
        return None;
    }
    let mut dbs: Vec<_> = fs::read_dir(beads.join("embeddeddolt"))
        .ok()?
        .filter_map(|e| Some(e.ok()?.path().join(".dolt/noms")))
        .filter(|noms| noms.join("manifest").is_file())
        .collect();
    if dbs.is_empty() {
        return None;
    }
    dbs.sort();
    Some(dbs)
}

/// What changes whenever the project's embedded Dolt store does: each database's manifest
/// bytes plus the name and length of every file beside it (a write appends to the journal),
/// and bd's own config. Not mtimes: Dolt rewrites the manifest's mtime on plain reads. Nor
/// `journal.idx`, an index of the journal that Dolt rewrites (shrinking it) without a write,
/// or the empty `LOCK` file, which holds no data.
/// None unless `<folder>/.beads/metadata.json` says the store is embedded and nothing points
/// bd elsewhere (a redirect, `BEADS_DIR`, `BEADS_DOLT_*`), so bd always runs.
fn store_key(folder: &std::path::Path) -> Option<Vec<u8>> {
    use std::fs;
    let beads = folder.join(".beads");
    let dbs = embedded_stores(folder)?;
    let mut key = folder.as_os_str().as_encoded_bytes().to_vec();
    for name in ["config.yaml", "metadata.json"] {
        key.push(0);
        key.extend(fs::read(beads.join(name)).unwrap_or_default());
    }
    for noms in dbs {
        key.push(0);
        key.extend(noms.as_os_str().as_encoded_bytes());
        key.push(0);
        key.extend(fs::read(noms.join("manifest")).ok()?);
        let mut files: Vec<(std::ffi::OsString, u64)> = fs::read_dir(&noms)
            .ok()?
            .filter_map(|e| {
                let e = e.ok()?;
                let meta = e.metadata().ok()?;
                let derived = e.file_name() == "journal.idx" || e.file_name() == "LOCK";
                (meta.is_file() && !derived).then(|| (e.file_name(), meta.len()))
            })
            .collect();
        files.sort();
        for (name, len) in files {
            key.push(0);
            key.extend(name.as_encoded_bytes());
            key.extend(len.to_le_bytes());
        }
    }
    Some(key)
}

/// Whether nothing above or below `b` among `beads` keeps it from an agent, nor `b` being an idea,
/// which is for people to think over: it isn't held for one reading, and it has no open child,
/// since what is left of a split task is in its children.
pub(crate) fn clear_to_take(b: &Bead, beads: &[Bead]) -> bool {
    !crate::ideas::is_idea(b)
        && !held_for_one_reading(b, beads)
        && !beads
            .iter()
            .any(|c| c.status != "closed" && c.parent.as_deref() == Some(b.id.as_str()))
}

/// Whether `b`, or a bead above it among `beads` (an epic or a task with child tasks), is
/// labelled one-reading: two people's asks wait for one agreed reading, and the label may sit on
/// the parent alone, so every task under it waits with it. A parent loop counts as not held.
fn held_for_one_reading(b: &Bead, beads: &[Bead]) -> bool {
    let mut seen = std::collections::HashSet::new();
    let mut at = Some(b);
    while let Some(x) = at.filter(|x| seen.insert(x.id.as_str())) {
        if x.labels.iter().any(|l| l == "one-reading") {
            return true;
        }
        at = x
            .parent
            .as_deref()
            .and_then(|p| beads.iter().find(|e| e.id == p));
    }
    false
}

/// One bead with its comments, for the card detail.
pub fn show(b: &KitchenBridge, project: &Project, id: &str) -> Result<BeadDetail> {
    show_checked(b, project, id, None, || Ok(()))
}

/// Read a bead with a caller check between the detail and comments commands. `comments` already
/// read for it are used as they are, without the second command.
pub(crate) fn show_checked(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    comments: Option<Vec<Comment>>,
    before_comments: impl FnOnce() -> Result<()>,
) -> Result<BeadDetail> {
    check_bead_id(id)?;
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        before_comments()?;
        return store.show(id);
    }
    let bead = parse_list(&bd_read(b, project, &["show", id, "--json"])?)?
        .into_iter()
        .next()
        .ok_or_else(|| BridgeError::Failed(format!("no bead {id}")))?;
    before_comments()?;
    let comments = match comments {
        Some(comments) => comments,
        None => parse_comments(&bd_read(b, project, &["comments", id, "--json"])?)?,
    };
    Ok(BeadDetail { bead, comments })
}

/// One bead's comments, oldest first.
pub fn comments(b: &KitchenBridge, project: &Project, id: &str) -> Result<Vec<Comment>> {
    check_bead_id(id)?;
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        return store.show(id).map(|detail| detail.comments);
    }
    parse_comments(&bd_read(b, project, &["comments", id, "--json"])?)
}

/// One project's comment times: per task, the comment count last read and the newest comment's
/// time. Saved in `comment-times/<project id>.json`, so a launch reads only the tasks whose count
/// moved. They count for the host and folder they were read from, and nowhere else. A comment
/// deleted and another added leaves the count, and so the saved time, as it was.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
struct CommentTimes {
    host: String,
    folder: String,
    tasks: std::collections::BTreeMap<String, (u64, Option<String>)>,
}

/// Each project's comment times since launch, by project id.
static KNOWN: std::sync::Mutex<Option<std::collections::HashMap<String, CommentTimes>>> =
    std::sync::Mutex::new(None);

/// How many tasks' comments are read at once, when each is read alone.
const COMMENT_READS: usize = 4;

/// The most tasks whose comments are read one bd run each. Every run waits its turn on the
/// store's lock and opens it, so past this one `bd export` costs less than the runs would.
pub(crate) const READ_ALONE: usize = 2;

/// How long one export's comments may answer another read: long enough for the Board's two reads
/// of one refresh. Until then a comment deleted and another added since, which leaves the count as
/// it was, can answer with the earlier words, which then stay until the count changes, as those of
/// a task already held do.
const EXPORT_SHARED_FOR: Duration = Duration::from_secs(30);

/// A project's last export: when it finished, and each open task's comments. None before one.
type Exported = Option<(
    std::time::Instant,
    std::collections::HashMap<String, Vec<Comment>>,
)>;

/// Each project's last export, by id, host and folder. A project's lock is held while its export
/// runs, so a read that comes meanwhile waits for that answer, and runs its own only if that
/// one failed or doesn't match its counts.
static EXPORTS: std::sync::Mutex<
    Option<std::collections::HashMap<String, std::sync::Arc<std::sync::Mutex<Exported>>>>,
> = std::sync::Mutex::new(None);

/// The comments of each `due` task, read at the comment count beside it: a task or two with a bd
/// run each, more with one export for them all. A task the export leaves out (closed since it was
/// listed) is read alone. A task that can't be read is left out. After a failed
/// export only the first `READ_ALONE` are read: a run for each would queue them all
/// on the store that just failed, and none would leave a project whose export always fails (a slow
/// link to another Mac) without its comments. Two that can't be read alone either hold up the rest
/// until an export works.
fn read_due(b: &KitchenBridge, project: &Project, due: &[(&String, u64)]) -> HeldComments {
    let mut got = HeldComments::new();
    let mut alone = due.to_vec();
    if due.len() > READ_ALONE {
        match exported_comments(b, project, due) {
            Ok(mut all) => alone.retain(|(id, count)| match all.remove(*id) {
                Some(comments) => {
                    got.insert((*id).clone(), (*count, comments));
                    false
                }
                None => true,
            }),
            Err(e) => {
                eprintln!("yoke: reading {} tasks' comments: {e}", due.len());
                alone.truncate(READ_ALONE);
            }
        }
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let read = || {
        let mut got = Vec::new();
        while let Some(&(id, count)) =
            alone.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
        {
            if let Ok(comments) = bd_read(b, project, &["comments", id, "--json"])
                .and_then(|out| parse_comments(&out))
            {
                got.push((id.clone(), (count, comments)));
            }
        }
        got
    };
    // one-shot: at most COMMENT_READS readers, each ending once no task is left to read.
    std::thread::scope(|scope| {
        let readers: Vec<_> = (0..COMMENT_READS.min(alone.len()))
            .map(|_| scope.spawn(read))
            .collect();
        for r in readers {
            got.extend(r.join().unwrap_or_default());
        }
    });
    got
}

/// The comments of those `due` tasks that `bd export` prints any for, from the project's last
/// export when it is recent and has every one of them at its count, else from a new one.
fn exported_comments(
    b: &KitchenBridge,
    project: &Project,
    due: &[(&String, u64)],
) -> Result<std::collections::HashMap<String, Vec<Comment>>> {
    let key = format!(
        "{}\n{}\n{}",
        project.id, project.kitchen.host, project.folder
    );
    let slot = EXPORTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_default()
        .entry(key)
        .or_default()
        .clone();
    let mut last = slot.lock().unwrap_or_else(|e| e.into_inner());
    let answers = last.as_ref().is_some_and(|(at, all)| {
        at.elapsed() < EXPORT_SHARED_FOR
            && due
                .iter()
                .all(|(id, count)| all.get(*id).is_some_and(|c| c.len() as u64 == *count))
    });
    if !answers {
        *last = None;
        let all = export_open(b, project)?;
        *last = Some((std::time::Instant::now(), all));
    }
    let all = last.as_ref().map(|(_, all)| all);
    Ok(due
        .iter()
        .filter_map(|(id, _)| Some(((*id).clone(), all?.get(*id)?.clone())))
        .collect())
}

/// Every open task's comments, for those that have any, in one bd run. Closed tasks are most of
/// what it prints and nobody asks for theirs, so they are dropped unparsed. A quote inside a JSON
/// string is escaped, so no task's words match; one whose metadata does is read alone.
fn export_open(
    b: &KitchenBridge,
    project: &Project,
) -> Result<std::collections::HashMap<String, Vec<Comment>>> {
    #[derive(Deserialize)]
    struct Line {
        id: String,
        #[serde(default)]
        comments: Option<Vec<Comment>>,
    }
    Ok(bd_read(b, project, &["export"])?
        .lines()
        .filter(|line| !line.contains(r#""status":"closed""#))
        .filter_map(|line| serde_json::from_str::<Line>(line).ok())
        .filter_map(|l| Some((l.id, l.comments.filter(|c| !c.is_empty())?)))
        .collect())
}

fn comment_times_file(b: &KitchenBridge, project: &Project) -> Option<std::path::PathBuf> {
    let id = &project.id;
    (!id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'))
    .then(|| {
        b.store()
            .dir()
            .join("comment-times")
            .join(format!("{id}.json"))
    })
}

/// One change bd recorded to a bead's status, priority, assignee or labels, or a claim of it, with
/// who made it, for the task's audit log. bd keeps them all as audit events, which `bd history
/// --events` prints from bd 1.3 on; for an older bd, its `interactions.jsonl` has the status,
/// priority and assignee changes as `field_change` lines. A label change has `field` `label` and
/// the label taken off in `before`, the one put on in `after`; a claim has `field` `claim` and who
/// claimed it in `after`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FieldChange {
    pub at: String,
    pub by: String,
    pub field: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// What the closer wrote when the change closed the bead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// How long the tracker folder `bd where` gave is used before it is asked again: a task page
/// reads its changes on every poll, and a tracker moves rarely.
const TRACKER_DIR_TTL: Duration = Duration::from_secs(300);

/// Each change bd recorded to `id`, oldest first: from its audit events, or from a bd too old to
/// read them, its `interactions.jsonl`, which bd 1.3 and later write only with `audit.enabled` on.
/// The tracker's folder comes from `bd where`, as the project's folder may point bd at another one,
/// asked again once it is `TRACKER_DIR_TTL` old; the lines are read with `grep` there, on the
/// project's own Mac, in the C locale so its message for a missing file reads the same everywhere.
/// A tracker with no such file has no changes yet.
pub fn field_changes(b: &KitchenBridge, project: &Project, id: &str) -> Result<Vec<FieldChange>> {
    if b.store().storage(&project.id)?.tasks != storage::Tasks::Beads {
        return Err(BridgeError::Refused(
            "This tracker doesn’t provide a Beads change history.".into(),
        ));
    }
    changes_within(b, project, id, EVENTS_REFUSED_TTL)
}

fn changes_within(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    ask_again: Duration,
) -> Result<Vec<FieldChange>> {
    match event_changes(b, project, id, ask_again)? {
        Some(changes) => Ok(changes),
        None => field_changes_within(b, project, id, TRACKER_DIR_TTL),
    }
}

fn field_changes_within(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    ttl: Duration,
) -> Result<Vec<FieldChange>> {
    type Dirs = std::collections::HashMap<(String, String), (String, std::time::Instant)>;
    static DIRS: std::sync::OnceLock<std::sync::Mutex<Dirs>> = std::sync::OnceLock::new();
    check_bead_id(id)?;
    let key = (project.kitchen.host.clone(), project.folder.clone());
    let dirs = DIRS.get_or_init(Default::default);
    let cached = dirs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .filter(|(_, at)| at.elapsed() < ttl)
        .map(|(dir, _)| dir.clone());
    let dir = match cached {
        Some(dir) => dir,
        None => {
            let dir = tracker_dir(&bd_read(b, project, &["where", "--json"])?)?;
            dirs.lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, (dir.clone(), std::time::Instant::now()));
            dir
        }
    };
    Ok(read_field_changes(b, project, id, &dir)?.unwrap_or_default())
}

/// `id`'s field changes in the tracker folder `dir`, or None when it has no interactions file.
fn read_field_changes(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    dir: &str,
) -> Result<Option<Vec<FieldChange>>> {
    let argv = [
        "/usr/bin/env".to_string(),
        "LC_ALL=C".into(),
        "grep".into(),
        "-F".into(),
        "-e".into(),
        format!("\"issue_id\":\"{id}\""),
        "--".into(),
        format!("{dir}/interactions.jsonl"),
    ];
    let out = b.run(
        &project.kitchen.host,
        Some(&project.folder),
        &argv,
        READ_TIMEOUT,
    )?;
    match out.code {
        Some(0) => Ok(Some(parse_field_changes(&out.stdout, id))),
        // No line names it.
        Some(1) => Ok(Some(Vec::new())),
        Some(2) if out.stderr.contains("No such file") => Ok(None),
        _ => Err(BridgeError::Failed(format!(
            "reading the tracker's changes: {}",
            first_line(out.stderr.trim())
        ))),
    }
}

/// How long a bd that refused `--events` is taken at its word before it is asked again.
const EVENTS_REFUSED_TTL: Duration = Duration::from_secs(10 * 60);

/// Each change of `id` bd recorded as an audit event, oldest first, or None from a bd too old to
/// read them (before 1.3, which refuses `--events`). That refusal is kept per host and folder
/// for `ask_again`, so polling an open task doesn't start a bd that can't answer each time, and
/// an upgraded bd is still noticed.
fn event_changes(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    ask_again: Duration,
) -> Result<Option<Vec<FieldChange>>> {
    static REFUSED: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, String), std::time::Instant>>,
    > = std::sync::OnceLock::new();
    check_bead_id(id)?;
    let key = (project.kitchen.host.clone(), project.folder.clone());
    let refused = REFUSED.get_or_init(Default::default);
    if refused
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .is_some_and(|at| at.elapsed() < ask_again)
    {
        return Ok(None);
    }
    match bd_read(b, project, &["history", id, "--events", "--json"]) {
        Ok(out) => {
            refused
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
            Ok(Some(parse_events(&parse_array(
                "bd history --events",
                &out,
            )?)))
        }
        Err(e) if refuses_events(&e) => {
            refused
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key, std::time::Instant::now());
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// Whether bd's answer to `history --events` says it has no such flag (bd 1.2 prints
/// `Error: unknown flag: --events`), not that the read failed.
fn refuses_events(e: &BridgeError) -> bool {
    matches!(e, BridgeError::Failed(m) if m.contains("unknown flag"))
}

/// The status, priority, assignee and label changes and the claims among bd's audit events.
/// An update (`updated`, `status_changed`, and `closed` or `reopened` made by `bd update`) has
/// the bead as it was in `old_value` and the fields set in `new_value`; `bd close` and
/// `bd reopen` put only the reason in `new_value`. A claim is one row, not also its status and
/// assignee.
fn parse_events(events: &[serde_json::Value]) -> Vec<FieldChange> {
    let text = |v: &serde_json::Value| match v {
        serde_json::Value::String(s) if !s.is_empty() => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    };
    let json = |v: &serde_json::Value| {
        v.as_str()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .filter(serde_json::Value::is_object)
    };
    let mut out = Vec::new();
    for e in events {
        let (Some(kind), Some(at)) = (e["event_type"].as_str(), e["created_at"].as_str()) else {
            continue;
        };
        let comment = e["comment"].as_str().unwrap_or_default();
        let mut push = |field: &str, before, after, reason| {
            out.push(FieldChange {
                at: at.to_string(),
                by: e["actor"].as_str().unwrap_or_default().to_string(),
                field: field.to_string(),
                before,
                after,
                reason,
            })
        };
        match (kind, json(&e["new_value"])) {
            ("updated" | "status_changed" | "closed" | "reopened", Some(set)) => {
                let was = json(&e["old_value"]).unwrap_or_default();
                for field in ["status", "priority", "assignee"] {
                    let Some(after) = set.get(field) else {
                        continue;
                    };
                    let (before, after) = (text(&was[field]), text(after));
                    if before != after {
                        push(field, before, after, None);
                    }
                }
            }
            ("closed", None) => push(
                "status",
                None,
                Some("closed".into()),
                text(&e["new_value"]).or_else(|| text(&e["comment"])),
            ),
            ("reopened", None) => push("status", Some("closed".into()), Some("open".into()), None),
            ("label_added", _) => {
                if let Some(label) = comment.strip_prefix("Added label: ") {
                    push("label", None, Some(label.into()), None);
                }
            }
            ("label_removed", _) => {
                if let Some(label) = comment.strip_prefix("Removed label: ") {
                    push("label", Some(label.into()), None, None);
                }
            }
            ("label_renamed", _) => {
                if let (Some(old), Some(new)) = (text(&e["old_value"]), text(&e["new_value"])) {
                    push("label", Some(old), Some(new), None);
                }
            }
            // Who it was claimed for is who claimed it; bd also writes it in `new_value`.
            ("claimed", set) => {
                let by = set
                    .and_then(|s| text(&s["assignee"]))
                    .or_else(|| text(&e["actor"]));
                if by.is_some() {
                    push("claim", None, by, None);
                }
            }
            _ => {}
        }
    }
    out
}

/// The tracker's folder from `bd where --json`: the object on the first line starting with `{`.
fn tracker_dir(stdout: &str) -> Result<String> {
    let start = stdout
        .match_indices('{')
        .find(|(i, _)| *i == 0 || stdout[..*i].ends_with('\n'))
        .map(|(i, _)| i)
        .ok_or_else(|| BridgeError::Parse(format!("bd where: {}", first_line(stdout.trim()))))?;
    let v = serde_json::Deserializer::from_str(&stdout[start..])
        .into_iter::<serde_json::Value>()
        .next()
        .and_then(|v| v.ok())
        .ok_or_else(|| BridgeError::Parse("bd where json".into()))?;
    v.get("path")
        .and_then(|p| p.as_str())
        .filter(|p| p.starts_with('/'))
        .map(str::to_string)
        .ok_or_else(|| BridgeError::Parse("bd where: no path".into()))
}

/// The `field_change` lines about exactly `id` (not a child such as `id.1`) in grep's output;
/// a line that isn't one is skipped. An empty value (an assignee taken off) reads as none.
fn parse_field_changes(stdout: &str, id: &str) -> Vec<FieldChange> {
    let text = |v: Option<&serde_json::Value>| match v {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(serde_json::Value::Number(n)) => Some(n.to_string()),
        _ => None,
    };
    stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v["kind"] == "field_change" && v["issue_id"] == id)
        .filter_map(|v| {
            let extra = &v["extra"];
            Some(FieldChange {
                at: v["created_at"].as_str()?.to_string(),
                by: v["actor"].as_str().unwrap_or_default().to_string(),
                field: extra["field"].as_str()?.to_string(),
                before: text(extra.get("old_value")),
                after: text(extra.get("new_value")),
                reason: text(extra.get("reason")),
            })
        })
        .collect()
}

/// When each of `ids` last had a comment, for those that have one. bd's list doesn't say, and
/// a comment leaves `updated_at` as it was. A task is read again only once its comment count
/// changes (`read_due`). One that can't be read at its current count answers `None`, so the
/// Board keeps the time it has for it and asks again.
pub fn last_comments(b: &KitchenBridge, project: &Project, ids: &[String]) -> Result<LastTimes> {
    let listed = recent(b, project, READ_TIMEOUT)?;
    Ok(last_comments_in(b, project, &listed, ids))
}

/// Per task with comments, its newest comment's time, or `None` when they couldn't be read.
pub type LastTimes = std::collections::BTreeMap<String, Option<String>>;

/// `last_comments` for a list already read, whose comment counts say which tasks to read again.
pub fn last_comments_in(
    b: &KitchenBridge,
    project: &Project,
    listed: &[Bead],
    ids: &[String],
) -> LastTimes {
    let counts: std::collections::HashMap<String, u64> = listed
        .iter()
        .filter_map(|bead| Some((bead.id.clone(), bead.comment_count?)))
        .collect();
    let wanted: Vec<(&String, u64)> = ids
        .iter()
        .filter_map(|id| Some((id, *counts.get(id)?)))
        .filter(|(id, count)| *count > 0 && check_bead_id(id).is_ok())
        .collect();
    let newest = |comments: Vec<Comment>| comments.into_iter().filter_map(|c| c.created_at).max();
    let remote = match TaskStore::for_project(b.store(), &project.id) {
        Ok(store) => store,
        Err(_) => {
            return wanted
                .into_iter()
                .map(|(id, _)| (id.clone(), None))
                .collect()
        }
    };
    if let Some(store) = remote {
        return wanted
            .into_iter()
            .filter_map(|(id, _)| match store.show(id) {
                Ok(detail) => Some((id.clone(), Some(newest(detail.comments)?))),
                Err(_) => Some((id.clone(), None)),
            })
            .collect();
    }
    let file = comment_times_file(b, project);
    let here = |t: &CommentTimes| t.host == project.kitchen.host && t.folder == project.folder;
    let fresh = || CommentTimes {
        host: project.kitchen.host.clone(),
        folder: project.folder.clone(),
        ..Default::default()
    };
    // Tasks gone from the list, or without comments now, are forgotten. Says whether any was.
    let forget = |t: &mut CommentTimes| {
        let before = t.tasks.len();
        t.tasks
            .retain(|id, _| counts.get(id).is_some_and(|&n| n > 0));
        t.tasks.len() != before
    };
    let known = || KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let held = known()
        .get_or_insert_default()
        .get(&project.id)
        .cloned()
        .or_else(|| {
            crate::store::read_json::<CommentTimes>(file.as_ref()?)
                .ok()
                .flatten()
        })
        .filter(here)
        .unwrap_or_else(fresh);
    let due: Vec<(&String, u64)> = wanted
        .iter()
        .copied()
        .filter(|(id, count)| held.tasks.get(*id).is_none_or(|(seen, _)| seen != count))
        .collect();
    let read: Vec<_> = read_due(b, project, &due)
        .into_iter()
        .map(|(id, (count, comments))| (id, (count, newest(comments))))
        .collect();
    // Merged into what is held now, which a call that overlapped this one may have added to.
    let mut known = known();
    let map = known.get_or_insert_default();
    let mut times = map.remove(&project.id).filter(here).unwrap_or(held);
    let changed = forget(&mut times) | !read.is_empty();
    // The newest read of each task wins, its count higher or lower (a comment can be deleted).
    // A call that listed earlier and finishes later can put back an older read; the answer
    // still checks counts, so that costs one more read, never a wrong time.
    times.tasks.extend(read);
    if changed {
        if let Some(path) = &file {
            // Written under the lock, so one project's saves land in the order they were made;
            // the file is a few KB. Unsaved, the times still hold until Yoke quits.
            let _ = crate::store::write_json(path, &times);
        }
    }
    // Only a time read at the task's current count: an older one may miss its newest comment.
    let out = wanted
        .iter()
        .filter_map(|(id, count)| match times.tasks.get(*id) {
            // Read, and no comment has a time: nothing to add, and reading again wouldn't help.
            Some((seen, None)) if seen == count => None,
            Some((seen, at)) if seen == count => Some(((*id).clone(), at.clone())),
            _ => Some(((*id).clone(), None)),
        })
        .collect();
    map.insert(project.id.clone(), times);
    out
}

/// Tasks' comments, by task id: the comment count they were read at and the comments.
type HeldComments = std::collections::HashMap<String, (u64, Vec<Comment>)>;

/// Each project's blocked-task comments read this run, by project id, host and folder. Held in
/// memory on this Mac only.
static BLOCKED_COMMENTS: std::sync::Mutex<Option<std::collections::HashMap<String, HeldComments>>> =
    std::sync::Mutex::new(None);

/// The comments of the named tasks, for the Board to draw a blocked task's Unblock note before a
/// read of the whole task answers. A task is read again only once bd's list counts a different
/// number of comments on it, so a new comment is seen on the next list; one with none answers
/// empty without a read. A task whose read failed answers `None`, so the Board asks again; one
/// bd's list doesn't count comments on (or doesn't list) is left out, since no read would help.
pub fn blocked_comments(
    b: &KitchenBridge,
    project: &Project,
    ids: &[String],
) -> Result<std::collections::BTreeMap<String, Option<Vec<Comment>>>> {
    let listed = recent(b, project, READ_TIMEOUT)?;
    blocked_comments_in(b, project, &listed, ids)
}

/// `blocked_comments` for a whole list already read, whose comment counts say which tasks to read
/// again. When more than `READ_ALONE` are due and the one read for them all fails, the first
/// `READ_ALONE` of `ids` that are due are the ones tried alone.
pub(crate) fn blocked_comments_in(
    b: &KitchenBridge,
    project: &Project,
    listed: &[Bead],
    ids: &[String],
) -> Result<std::collections::BTreeMap<String, Option<Vec<Comment>>>> {
    let counts: std::collections::HashMap<String, u64> = listed
        .iter()
        .filter_map(|bead| Some((bead.id.clone(), bead.comment_count?)))
        .collect();
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        // A provider switch can reuse task ids with the same counts. Keep the local
        // comment cache exclusively for Beads, even when a remote read fails.
        return Ok(ids
            .iter()
            .filter_map(|id| {
                let count = *counts.get(id)?;
                check_bead_id(id).ok()?;
                let items = if count == 0 {
                    Some(Vec::new())
                } else {
                    store.show(id).ok().map(|detail| detail.comments)
                };
                Some((id.clone(), items))
            })
            .collect());
    }
    let key = format!(
        "{}\n{}\n{}",
        project.id, project.kitchen.host, project.folder
    );
    let held = || BLOCKED_COMMENTS.lock().unwrap_or_else(|e| e.into_inner());
    let known = held()
        .get_or_insert_default()
        .get(&key)
        .cloned()
        .unwrap_or_default();
    let wanted: Vec<(&String, u64)> = ids
        .iter()
        .filter_map(|id| Some((id, *counts.get(id)?)))
        .filter(|(id, _)| check_bead_id(id).is_ok())
        .collect();
    let due: Vec<(&String, u64)> = wanted
        .iter()
        .copied()
        .filter(|(id, count)| *count > 0 && known.get(*id).is_none_or(|(seen, _)| seen != count))
        .collect();
    let read = read_due(b, project, &due);
    let mut all = held();
    let map = all.get_or_insert_default();
    let mut tasks = map.remove(&key).unwrap_or(known);
    tasks.extend(read);
    // The Board and the Inbox ask about different tasks, so what's kept is whatever bd still lists.
    tasks.retain(|id, _| counts.contains_key(id));
    let out = wanted
        .iter()
        .map(|(id, count)| {
            let comments = match tasks.get(*id) {
                _ if *count == 0 => Some(Vec::new()),
                Some((seen, comments)) if seen == count => Some(comments.clone()),
                _ => None,
            };
            ((*id).clone(), comments)
        })
        .collect();
    map.insert(key, tasks);
    Ok(out)
}

/// The list as a room's snapshot carries it: each in-progress task, not an epic, with
/// `last_comment`, its newest comment time, or null when it has none, so a guest's Board tells
/// when it last moved as the host's does (`last_comments`). False when its comments couldn't be
/// read, so a guest keeps the time it has. It is never left out: a guest's Board takes a list
/// without the field for one from a host that sends no times, and an older one reads false as null.
pub fn with_last_comments(
    beads: Vec<Bead>,
    last: impl FnOnce(&[Bead], &[String]) -> LastTimes,
) -> serde_json::Result<serde_json::Value> {
    let working: Vec<String> = beads
        .iter()
        .filter(|b| b.status == "in_progress" && b.issue_type != "epic")
        .map(|b| b.id.clone())
        .collect();
    let times = if working.is_empty() {
        Default::default()
    } else {
        last(&beads, &working)
    };
    let mut v = serde_json::to_value(beads)?;
    for bead in v.as_array_mut().into_iter().flatten() {
        let Some(id) = bead["id"]
            .as_str()
            .filter(|id| working.iter().any(|w| w == id))
        else {
            continue;
        };
        // Null for a task without comments: a guest then knows this host sends the times, and
        // tells its age from `updated_at`; a host that sends none leaves a guest no age at all.
        bead["last_comment"] = match times.get(id) {
            Some(None) => false.into(),
            read => serde_json::json!(read),
        };
    }
    Ok(v)
}

/// Put the one-reading hold on `ids`, or take it off them, as `actor`.
pub(crate) fn hold(
    b: &KitchenBridge,
    project: &Project,
    ids: &[String],
    on: bool,
    actor: &str,
) -> Result<()> {
    reaching(b, |moved| hold_with(b, project, ids, on, actor, moved))
}

fn hold_with(
    b: &KitchenBridge,
    project: &Project,
    ids: &[String],
    on: bool,
    actor: &str,
    moved: &Moved,
) -> Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut args = vec!["update"];
    for id in ids {
        check_bead_id(id)?;
        args.push(id);
    }
    if let Some(server) = moved_to(b, project, moved.servers)? {
        let mut any = false;
        let held = ids.iter().try_for_each(|id| {
            project_tasks::board::label(server.as_ref(), id, crate::asks::ONE_READING, on)?;
            any = true;
            Ok(())
        });
        return moved.settled_each(project, any, held);
    }
    let flag = if on { "--add-label" } else { "--remove-label" };
    args.extend([flag, crate::asks::ONE_READING, "--actor", actor]);
    bd(b, project, &args)?;
    Ok(())
}

/// Finds the server of a moved project, by its id.
pub(crate) type Servers<'a> =
    dyn Fn(&str) -> std::result::Result<Box<dyn project_tasks::Server>, String> + 'a;

/// How this Mac reaches a project that moved to its server: the server, and how the project's bd
/// copy catches up with it.
pub(crate) struct Moved<'a> {
    pub servers: &'a Servers<'a>,
    /// Brings the project's bd copy up to date from its server now, so what the Board reads right
    /// after a write shows it.
    pub catch_up: &'a dyn Fn(&Project),
}

impl Moved<'_> {
    /// `done`, once the bd copy shows it: also when the server may have made the change without
    /// Yoke knowing, so what is read next says whether it did. Not when the server gave no answer:
    /// the person has waited out every try, a pass would wait them out again, and the loop's next
    /// pass (`bd_mirror::EVERY`) catches up.
    fn settled<T>(&self, project: &Project, done: Result<T>) -> Result<T> {
        let reached = match &done {
            Ok(_) => true,
            Err(BridgeError::Unconfirmed(why)) => !project_tasks::no_answer(why),
            Err(_) => false,
        };
        if reached {
            (self.catch_up)(project);
        }
        done
    }

    /// `done` for a change to several tasks, once the bd copy shows it: whatever stopped it,
    /// unless the server gave no answer before `any` task went through, as in [`Self::settled`].
    fn settled_each(&self, project: &Project, any: bool, done: Result<()>) -> Result<()> {
        let silent = matches!(&done, Err(BridgeError::Unconfirmed(why) | BridgeError::Refused(why))
            if project_tasks::no_answer(why));
        if any || !silent {
            (self.catch_up)(project);
        }
        done
    }
}

/// Set each of `ids` to `priority` in one call, in a project whose tasks are in this Mac's own bd.
pub fn set_priorities(
    b: &KitchenBridge,
    project: &Project,
    ids: &[String],
    priority: u8,
) -> Result<()> {
    let mut args = vec!["update"];
    for id in ids {
        check_bead_id(id)?;
        args.push(id);
    }
    let priority = priority.to_string();
    args.extend(["--priority", &priority]);
    bd(b, project, &args)?;
    Ok(())
}

/// Runs `f` with the real way this Mac reaches a moved project.
fn reaching<T>(b: &KitchenBridge, f: impl FnOnce(&Moved) -> T) -> T {
    let servers = crate::bd_mirror::server_of(b.store().dir());
    let catch_up = |project: &Project| catch_up(b, project);
    f(&Moved {
        servers: &servers,
        catch_up: &catch_up,
    })
}

/// Brings a moved project's bd copy up to date from its server now, waiting behind a pass already
/// under way, rather than leaving the Board on the old copy until the loop's next pass
/// (`bd_mirror::EVERY`). The change that asked for it returns only after this pass, so its time
/// includes the pass's. A pass that fails can leave the copy behind the server; the app log says why
/// (once while the same failure repeats), and the loop tries again.
fn catch_up(b: &KitchenBridge, project: &Project) {
    let dir = b.store().dir();
    let running = || !dir.join(crate::stop::FILE).exists();
    let server = crate::bd_mirror::server_of(dir);
    let pass = b.local_search_path().and_then(|path| {
        crate::bd_mirror::mirror_project(
            dir,
            project,
            path,
            &server,
            &running,
            true,
            &crate::chat::now_ms,
        )
    });
    if let Err(e) = pass {
        crate::applog::write(&format!("bd copy of {}: {e}", project.name));
    }
}

/// Said when a change to a moved project is asked for while everything is stopped.
pub(crate) const STOPPED_ON_SERVER: &str =
    "Everything is stopped, so Yoke doesn't reach this project's server. Resume, then try again.";

/// The server of `project` when it has moved there, where bd refuses writes, else none. Refused
/// while everything is stopped, since a change there would go over the network.
fn moved_to(
    b: &KitchenBridge,
    project: &Project,
    servers: &Servers,
) -> Result<Option<Box<dyn project_tasks::Server>>> {
    if !crate::bd_mirror::kept_here(project) {
        return Ok(None);
    }
    if b.store().dir().join(crate::stop::FILE).try_exists()? {
        return Err(BridgeError::Refused(STOPPED_ON_SERVER.into()));
    }
    servers(&project.id).map(Some).map_err(BridgeError::Refused)
}

/// The server a moved project's memories are on, when they are kept in bd.
fn memory_server(
    b: &KitchenBridge,
    project: &Project,
    servers: &Servers,
) -> Result<Option<Box<dyn project_tasks::Server>>> {
    if b.store().storage(&project.id)?.memories != crate::storage::Memories::Beads {
        return Ok(None);
    }
    moved_to(b, project, servers)
}

/// Adds an open task called `title`, described by `words`, that carries `labels` from the start, so
/// no reader sees it without them. Returns its id. An add that may have happened without saying so
/// is `Unconfirmed`: asking again could add a second.
pub(crate) fn add_labelled(
    b: &KitchenBridge,
    project: &Project,
    title: &str,
    words: &str,
    labels: &[&str],
    actor: &str,
) -> Result<String> {
    reaching(b, |moved| {
        add_labelled_with(b, project, title, words, labels, actor, moved)
    })
}

fn add_labelled_with(
    b: &KitchenBridge,
    project: &Project,
    title: &str,
    words: &str,
    labels: &[&str],
    actor: &str,
    moved: &Moved,
) -> Result<String> {
    if TaskStore::for_project(b.store(), &project.id)?.is_some() {
        return Err(BridgeError::Refused(
            "Yoke can't add ideas where this project keeps its tasks.".into(),
        ));
    }
    if let Some(server) = moved_to(b, project, moved.servers)? {
        let id = project_tasks::board::add_labelled(server.as_ref(), title, words, labels)?;
        (moved.catch_up)(project);
        return Ok(id);
    }
    // `=` keeps text that starts with `-` the flag's value.
    let args = [
        "create",
        &format!("--title={title}"),
        &format!("--description={words}"),
        "--type",
        "task",
        "--labels",
        &labels.join(","),
        "--silent",
        "--actor",
        actor,
    ];
    let said = bd(b, project, &args).map_err(|e| match e {
        BridgeError::Timeout(why) | BridgeError::Unreachable(why) => BridgeError::Unconfirmed(why),
        e => e,
    })?;
    // A notice may come before the id, which is the last line.
    let id = said.trim().lines().last().unwrap_or_default().trim();
    check_bead_id(id)
        .map_err(|_| BridgeError::Unconfirmed("bd didn't say what it added".into()))?;
    Ok(id.to_string())
}

/// Set a bead's priority, 0 (urgent) to 4 (someday).
pub fn set_priority(b: &KitchenBridge, project: &Project, id: &str, priority: u8) -> Result<()> {
    reaching(b, |moved| {
        set_priority_with(b, project, id, priority, moved)
    })
}

fn set_priority_with(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    priority: u8,
    moved: &Moved,
) -> Result<()> {
    check_bead_id(id)?;
    if priority > 4 {
        return Err(BridgeError::Invalid(format!(
            "priority {priority} is not 0-4"
        )));
    }
    if let Some(store) = TaskStore::for_project(b.store(), &project.id)? {
        return store.write(id, Change::Priority(priority), &b.host_author().name);
    }
    if let Some(server) = moved_to(b, project, moved.servers)? {
        let done = project_tasks::board::priority(server.as_ref(), id, priority);
        return moved.settled(project, done);
    }
    bd(
        b,
        project,
        &["update", id, "--priority", &priority.to_string()],
    )?;
    Ok(())
}

/// A memory saved with `bd remember`, which every agent sees in `bd prime`. Its priority,
/// when it has one, is the `[P0]`-`[P4]` that starts its text, and who it came from is the
/// `(said by …)` that ends it (`said.rs`), so agents see both too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedMemory {
    pub key: String,
    pub text: String,
    pub priority: Option<u8>,
    /// None for a memory saved without one (before Yoke wrote them, or by hand).
    pub said: Option<Said>,
}

/// Save a verified conversation excerpt with its source attribution, as the requesting
/// agent. An existing key is left alone, including its text, priority and attribution.
pub(crate) fn remember_excerpt(
    b: &KitchenBridge,
    project: &Project,
    key: &str,
    text: &str,
    source: &Said,
    actor: &str,
) -> Result<()> {
    reaching(b, |moved| {
        remember_excerpt_with(b, project, key, text, source, actor, moved)
    })
}

fn remember_excerpt_with(
    b: &KitchenBridge,
    project: &Project,
    key: &str,
    text: &str,
    source: &Said,
    actor: &str,
    moved: &Moved,
) -> Result<()> {
    let server = memory_server(b, project, moved.servers)?;
    if saved(b, project, server.as_deref())?
        .iter()
        .any(|m| m.key == key)
    {
        return Ok(());
    }
    let args = remember_args(key, text, None, Some(source), actor)?;
    if let Some(server) = server.as_deref() {
        use sha2::Digest;
        let id = format!("capture-{:x}", sha2::Sha256::digest(key.as_bytes()));
        project_tasks::remember(server, &id[..48], Some(actor), key, Some(&args[6])).map_err(
            |r| {
                if r.code.is_some() {
                    BridgeError::Invalid(r.why)
                } else {
                    BridgeError::Failed(r.why)
                }
            },
        )?;
        (moved.catch_up)(project);
    } else {
        save_memory_args(b, project, None, &args)?;
    }
    Ok(())
}

/// The project's saved memories, highest priority first, then by key.
pub fn memories(b: &KitchenBridge, project: &Project) -> Result<Vec<SavedMemory>> {
    if let Some(items) = storage::read_memories(b.store(), &project.id)? {
        return parse_memories(&serde_json::to_string(&items).map_err(std::io::Error::other)?);
    }
    parse_memories(&bd(b, project, &["memories", "--json"])?)
}

/// Save memory `key` (new or replacing its text) from Yoke's Memory view, as `host`. A memory
/// keeps who it came from across edits; one that has nobody yet is credited to `host`, now.
pub fn remember(
    b: &KitchenBridge,
    project: &Project,
    key: &str,
    text: &str,
    priority: Option<u8>,
    host: &str,
    now: u64,
) -> Result<()> {
    reaching(b, |moved| {
        remember_with(b, project, key, text, priority, host, now, moved)
    })
}

#[allow(clippy::too_many_arguments)]
fn remember_with(
    b: &KitchenBridge,
    project: &Project,
    key: &str,
    text: &str,
    priority: Option<u8>,
    host: &str,
    now: u64,
    moved: &Moved,
) -> Result<()> {
    let server = memory_server(b, project, moved.servers)?;
    let done = remember_on(
        b,
        project,
        server.as_deref(),
        key,
        text,
        priority,
        host,
        now,
    );
    if server.is_none() {
        return done;
    }
    moved.settled(project, done)
}

#[allow(clippy::too_many_arguments)]
fn remember_on(
    b: &KitchenBridge,
    project: &Project,
    server: Option<&dyn project_tasks::Server>,
    key: &str,
    text: &str,
    priority: Option<u8>,
    host: &str,
    now: u64,
) -> Result<()> {
    let said = credit(&saved(b, project, server)?, key, host, now);
    let args = remember_args(key, text, priority, Some(&said), host)?;
    save_memory_args(b, project, server, &args)
}

fn save_memory_args(
    b: &KitchenBridge,
    project: &Project,
    server: Option<&dyn project_tasks::Server>,
    args: &[String],
) -> Result<()> {
    let key = &args[2];
    if let Some(server) = server {
        return project_tasks::board::remember(server, key, Some(&args[6]));
    }
    if storage::save_memory(b.store(), &project.id, key, &args[6], false)? {
        return Ok(());
    }
    bd(
        b,
        project,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
    )
    .map(|_| ())
}

/// Delete memory `key` (`bd forget`) as `host`, returning it as it was so it can be restored.
pub fn forget(b: &KitchenBridge, project: &Project, key: &str, host: &str) -> Result<SavedMemory> {
    reaching(b, |moved| forget_with(b, project, key, host, moved))
}

fn forget_with(
    b: &KitchenBridge,
    project: &Project,
    key: &str,
    host: &str,
    moved: &Moved,
) -> Result<SavedMemory> {
    let server = memory_server(b, project, moved.servers)?;
    let was = forget_on(b, project, server.as_deref(), key, host);
    if server.is_none() {
        return was;
    }
    moved.settled(project, was)
}

fn forget_on(
    b: &KitchenBridge,
    project: &Project,
    server: Option<&dyn project_tasks::Server>,
    key: &str,
    host: &str,
) -> Result<SavedMemory> {
    let was = find(&saved(b, project, server)?, key)?;
    let args = forget_args(key, host)?;
    if let Some(server) = server {
        return project_tasks::board::remember(server, key, None).map(|_| was);
    }
    if storage::delete_memory(b.store(), &project.id, key)? {
        return Ok(was);
    }
    bd(b, project, &args).map(|_| was)
}

/// Put back a memory `forget` deleted, with its text, priority and the human it came from.
/// Refused when the key was saved again since, so an undo never overwrites newer words.
pub fn restore(b: &KitchenBridge, project: &Project, m: &SavedMemory, host: &str) -> Result<()> {
    reaching(b, |moved| restore_with(b, project, m, host, moved))
}

fn restore_with(
    b: &KitchenBridge,
    project: &Project,
    m: &SavedMemory,
    host: &str,
    moved: &Moved,
) -> Result<()> {
    let server = memory_server(b, project, moved.servers)?;
    let done = restore_on(b, project, server.as_deref(), m, host);
    if server.is_none() {
        return done;
    }
    moved.settled(project, done)
}

fn restore_on(
    b: &KitchenBridge,
    project: &Project,
    server: Option<&dyn project_tasks::Server>,
    m: &SavedMemory,
    host: &str,
) -> Result<()> {
    if saved(b, project, server)?.iter().any(|s| s.key == m.key) {
        return Err(BridgeError::Invalid(format!(
            "mem:{} was saved again after it was deleted; edit that one instead",
            m.key
        )));
    }
    let args = remember_args(&m.key, &m.text, m.priority, m.said.as_ref(), host)?;
    if let Some(server) = server {
        return project_tasks::board::remember(server, &m.key, Some(&args[6]));
    }
    if storage::save_memory(b.store(), &project.id, &m.key, &args[6], true)? {
        return Ok(());
    }
    bd(
        b,
        project,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
    )
    .map(|_| ())
}

/// The project's memories, read from its server when it has moved there, since bd's copy of them
/// can be behind it.
fn saved(
    b: &KitchenBridge,
    project: &Project,
    server: Option<&dyn project_tasks::Server>,
) -> Result<Vec<SavedMemory>> {
    match server {
        Some(server) => {
            parse_memories(&project_tasks::board::memories(server).map_err(BridgeError::Refused)?)
        }
        None => memories(b, project),
    }
}

fn find(saved: &[SavedMemory], key: &str) -> Result<SavedMemory> {
    saved
        .iter()
        .find(|m| m.key == key)
        .cloned()
        .ok_or_else(|| BridgeError::Invalid(format!("nothing is saved as mem:{key}")))
}

fn forget_args<'a>(key: &'a str, actor: &'a str) -> Result<[&'a str; 4]> {
    if !is_memory_key(key) {
        return Err(BridgeError::Invalid(format!("not a memory key: {key:?}")));
    }
    // bd forget takes no `--`, so a key that could read as a flag is refused above.
    Ok(["forget", key, "--actor", actor])
}

/// Who memory `key` is credited to when saved: whoever it already names, else `host`, now.
fn credit(saved: &[SavedMemory], key: &str, host: &str, now: u64) -> Said {
    saved
        .iter()
        .find(|m| m.key == key)
        .and_then(|m| m.said.clone())
        .unwrap_or(Said {
            by: host.to_string(),
            at: now - now % 60_000,
            message: None,
        })
}

/// A memory key as Yoke writes and links them (`mem:<key>`): lowercase letters, digits and
/// `-_.`, starting and ending with a letter or digit, as the chat's pills read them.
pub fn is_memory_key(key: &str) -> bool {
    let alnum = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    key.len() <= 100
        && key.starts_with(alnum)
        && key.ends_with(alnum)
        && key.chars().all(|c| alnum(c) || "-_.".contains(c))
}

/// `text`'s leading `[Pn] ` as a priority, and the rest.
pub fn split_priority(text: &str) -> (Option<u8>, &str) {
    let b = text.as_bytes();
    if b.len() >= 4 && b[0] == b'[' && b[1] == b'P' && (b'0'..=b'4').contains(&b[2]) && b[3] == b']'
    {
        return (Some(b[2] - b'0'), text[4..].trim_start());
    }
    (None, text)
}

fn remember_args(
    key: &str,
    text: &str,
    priority: Option<u8>,
    said: Option<&Said>,
    actor: &str,
) -> Result<Vec<String>> {
    if !is_memory_key(key) {
        return Err(BridgeError::Invalid(format!("not a memory key: {key:?}")));
    }
    // A priority or attribution typed into the text itself is replaced, not stacked.
    let (_, body) = split_priority(text.trim());
    let (body, _) = said::split(body);
    let body = body.trim();
    if body.is_empty() {
        return Err(BridgeError::Invalid("a memory needs some text".into()));
    }
    let body = format!("{body}{}", said.map(Said::trailer).unwrap_or_default());
    let text = match priority {
        Some(p) if p <= 4 => format!("[P{p}] {body}"),
        Some(p) => return Err(BridgeError::Invalid(format!("priority {p} is not 0-4"))),
        None => body,
    };
    Ok(["remember", "--key", key, "--actor", actor, "--", &text]
        .map(String::from)
        .to_vec())
}

/// `bd memories --json`: an object of key → text (plus a `schema_version` number).
fn parse_memories(stdout: &str) -> Result<Vec<SavedMemory>> {
    // The object starts a line; a notice line before it may hold braces.
    let start = if stdout.trim_start().starts_with('{') {
        stdout.find('{')
    } else {
        stdout.find("\n{").map(|i| i + 1)
    };
    let Some(start) = start else {
        return Ok(Vec::new());
    };
    let map: serde_json::Map<String, serde_json::Value> =
        serde_json::Deserializer::from_str(&stdout[start..])
            .into_iter()
            .next()
            .transpose()
            .map_err(|e| BridgeError::Parse(format!("bd memories json: {e}")))?
            .unwrap_or_default();
    let mut out: Vec<SavedMemory> = map
        .into_iter()
        .filter_map(|(key, v)| {
            let raw = v.as_str()?;
            let (priority, text) = split_priority(raw);
            let (text, said) = said::split(text);
            Some(SavedMemory {
                key,
                text: text.to_string(),
                priority,
                said,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        a.priority
            .unwrap_or(9)
            .cmp(&b.priority.unwrap_or(9))
            .then(a.key.cmp(&b.key))
    });
    Ok(out)
}

/// A change made from the board, recorded under the host's name.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Write {
    Title {
        title: String,
    },
    Comment {
        text: String,
    },
    Status {
        status: String,
    },
    /// Opened again, only while it is closed.
    Reopen,
    /// Closed again with the reason it had, only while it is open: reopening a task clears the
    /// reason, and with it the pull requests it names.
    Close {
        reason: String,
    },
    Label {
        label: String,
    },
    /// An epic's rank; none takes it off (back to unranked).
    Rank {
        rank: Option<u32>,
    },
    /// Who the task is assigned to; empty takes the assignee off.
    Assignee {
        assignee: String,
    },
}

/// What a person can add from the Board.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NewKind {
    Task,
    Epic,
}

impl NewKind {
    pub(crate) fn name(self) -> &'static str {
        match self {
            NewKind::Task => "task",
            NewKind::Epic => "epic",
        }
    }
}

/// Add an open task or epic called `title`, in no epic, as `actor`; returns its id.
pub fn create(
    b: &KitchenBridge,
    project: &Project,
    kind: NewKind,
    title: &str,
    actor: &str,
) -> Result<String> {
    reaching(b, |moved| {
        create_with(b, project, kind, title, actor, moved)
    })
}

/// Why bd didn't add an item, as `Unconfirmed` when it may have.
fn maybe_added(e: BridgeError) -> BridgeError {
    match e {
        BridgeError::Timeout(why) | BridgeError::Unreachable(why) => BridgeError::Unconfirmed(why),
        e => e,
    }
}

fn create_with(
    b: &KitchenBridge,
    project: &Project,
    kind: NewKind,
    title: &str,
    actor: &str,
    moved: &Moved,
) -> Result<String> {
    let title = title.trim();
    if title.is_empty() || title.contains(['\n', '\r']) {
        return Err(BridgeError::Invalid("a title is one line of text".into()));
    }
    if TaskStore::for_project(b.store(), &project.id)?.is_some() {
        return Err(BridgeError::Refused(
            "Yoke can't add tasks where this project keeps them. Add it there and it shows here."
                .into(),
        ));
    }
    if let Some(server) = moved_to(b, project, moved.servers)? {
        let made = project_tasks::board::create(server.as_ref(), kind, title);
        return moved.settled(project, made);
    }
    // `=` keeps a title that starts with `-` the flag's value.
    let args = [
        "create",
        &format!("--title={title}"),
        "--type",
        kind.name(),
        "--silent",
        "--actor",
        actor,
    ];
    let said = bd(b, project, &args).map_err(maybe_added)?;
    // A notice may come before the id, which is the last line.
    let id = said.trim().lines().last().unwrap_or_default().trim();
    check_bead_id(id)
        .map_err(|_| BridgeError::Unconfirmed("bd didn't say what it added".into()))?;
    Ok(id.to_string())
}

/// Why `bead` may not go In progress: a task needs someone Responsible for it (its
/// assignee) first, and stays in Backlog until it has one. An epic's status comes from its
/// tasks.
pub fn start_refusal(bead: &Bead) -> Option<String> {
    let nobody = bead.assignee.as_deref().is_none_or(|a| a.trim().is_empty());
    (bead.issue_type != "epic" && nobody).then(|| {
        "Nobody is Responsible for this task yet. Pick who has it before it goes In progress."
            .to_string()
    })
}

impl Write {
    /// The status this write gives the task, when it gives one.
    pub fn status(&self) -> Option<&str> {
        match self {
            Write::Status { status } => Some(status),
            Write::Reopen => Some("open"),
            Write::Close { .. } => Some("closed"),
            _ => None,
        }
    }

    /// Whether a task with this status and close reason still needs this write: false when it is
    /// already as the write would leave it, `Changed` when someone else has moved it on.
    pub fn still_applies(&self, status: &str, reason: Option<&str>) -> Result<bool> {
        let why = match (self, status) {
            (Write::Reopen, "closed") | (Write::Close { .. }, "open") => return Ok(true),
            (Write::Reopen, _) => "Someone had already reopened the task.",
            (Write::Close { reason: ours }, "closed") => {
                if reason.unwrap_or_default().trim() == ours.trim() {
                    return Ok(false);
                }
                "Someone had already closed it."
            }
            (Write::Close { .. }, "in_progress") => {
                "Work on the task has started again, so it wasn't closed. You can close it on the Board."
            }
            (Write::Close { .. }, _) => {
                "The task has changed since, so it wasn't closed. You can close it on the Board."
            }
            _ => return Ok(true),
        };
        Err(BridgeError::Changed(why.into()))
    }
}

/// Apply `w` to bead `id` as `actor`.
pub fn write(b: &KitchenBridge, project: &Project, id: &str, w: &Write, actor: &str) -> Result<()> {
    reaching(b, |moved| write_with(b, project, id, w, actor, moved))
}

fn write_with(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    w: &Write,
    actor: &str,
    moved: &Moved,
) -> Result<()> {
    let commands = write_commands(id, w, actor)?;
    let remote = TaskStore::for_project(b.store(), &project.id)?;
    let starts = matches!(w, Write::Status { status } if status == "in_progress");
    let gives = match w {
        Write::Assignee { assignee } => Some(assignee.trim()).filter(|a| !a.is_empty()),
        _ => None,
    };
    // An assignment is read first only when a blocking rule could refuse it.
    let guarded = gives.is_some()
        && !crate::rule_check::blocking_labels(b.store().dir(), &project.id).is_empty();
    if starts || guarded {
        let bead = if let Some(store) = &remote {
            store.show(id)?.bead
        } else {
            parse_list(&bd_read(b, project, &["show", id, "--json"])?)?
                .into_iter()
                .next()
                .ok_or_else(|| BridgeError::Failed(format!("no bead {id}")))?
        };
        if starts {
            if let Some(why) = start_refusal(&bead) {
                return Err(BridgeError::Refused(why));
            }
        }
        let agent = gives.or(bead.assignee.as_deref()).unwrap_or_default();
        crate::rule_check::guard(b, project, &bead, agent, actor)?;
    }
    if let Some(store) = remote {
        return store.write(id, Change::Edit(w), actor);
    }
    if let Some(server) = moved_to(b, project, moved.servers)? {
        let done = project_tasks::board::write(server.as_ref(), id, w);
        if matches!(done, Err(BridgeError::Changed(_))) {
            // The bd copy the person was looking at is behind the server.
            (moved.catch_up)(project);
        }
        return moved.settled(project, done);
    }
    let run = || {
        commands.iter().try_for_each(|args| {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            bd(b, project, &args).map(drop)
        })
    };
    if !matches!(w, Write::Reopen | Write::Close { .. }) {
        return run();
    }
    // bd has no write that depends on the status, so it is read just before.
    let now = || {
        parse_list(&bd_read(b, project, &["show", id, "--json"])?)?
            .into_iter()
            .next()
            .ok_or_else(|| BridgeError::Failed(format!("no bead {id}")))
    };
    let bead = now()?;
    if !w.still_applies(&bead.status, bead.close_reason.as_deref())? {
        return Ok(());
    }
    let done = run();
    if matches!(w, Write::Reopen) {
        return done;
    }
    // `bd close` says it closed a task someone else had closed just before, and can fail after
    // closing one, so the reason the task holds says whose close it was.
    match now() {
        Ok(bead) if bead.status == "closed" => w
            .still_applies(&bead.status, bead.close_reason.as_deref())
            .map(drop),
        Ok(_) => done,
        Err(e) => Err(BridgeError::Unconfirmed(e.to_string())),
    }
}

fn write_commands(id: &str, w: &Write, actor: &str) -> Result<Vec<Vec<String>>> {
    let mut commands = vec![write_args(id, w, actor)?];
    if w.status() == Some("closed") {
        commands.push(vec![
            "update".into(),
            id.into(),
            "--remove-label".into(),
            "needs-you".into(),
            "--actor".into(),
            actor.into(),
        ]);
    }
    Ok(commands)
}

const STATUSES: &[&str] = &["open", "blocked", "in_progress", "closed"];

fn write_args(id: &str, w: &Write, actor: &str) -> Result<Vec<String>> {
    check_bead_id(id)?;
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut args = match w {
        Write::Title { title } if !title.trim().is_empty() => {
            vec![
                "update".into(),
                id.into(),
                format!("--title={}", title.trim()),
            ]
        }
        Write::Comment { text } if !text.trim().is_empty() => {
            s(&["comment", id, "--", text.trim()])
        }
        Write::Status { status } if status == "closed" => s(&["close", id]),
        // `=` keeps a reason that starts with `-` the flag's value.
        Write::Close { reason } if !reason.trim().is_empty() => {
            vec![
                "close".into(),
                id.into(),
                format!("--reason={}", reason.trim()),
            ]
        }
        Write::Reopen => s(&[
            "update",
            id,
            "--status",
            "open",
            "--remove-label",
            "needs-you",
        ]),
        Write::Status { status } if STATUSES.contains(&status.as_str()) => {
            if status == "blocked" {
                s(&["update", id, "--status", status])
            } else {
                s(&[
                    "update",
                    id,
                    "--status",
                    status,
                    "--remove-label",
                    "needs-you",
                ])
            }
        }
        Write::Status { status } => {
            return Err(BridgeError::Invalid(format!("unknown status: {status:?}")))
        }
        Write::Label { label } if is_label(label) => s(&["update", id, "--add-label", label]),
        Write::Rank { rank: Some(0) } => {
            return Err(BridgeError::Invalid("rank starts at 1".into()))
        }
        Write::Rank { rank: Some(n) } => {
            vec![
                "update".into(),
                id.into(),
                "--set-metadata".into(),
                format!("rank={n}"),
            ]
        }
        Write::Rank { rank: None } => s(&["update", id, "--unset-metadata", "rank"]),
        Write::Assignee { assignee } => vec!["update".into(), id.into(), assignee_arg(assignee)?],
        _ => return Err(BridgeError::Invalid("nothing to write".into())),
    };
    // Flags go before `--`, which ends them for a comment's text.
    let at = args.iter().position(|a| a == "--").unwrap_or(args.len());
    args.splice(at..at, s(&["--actor", actor]));
    Ok(args)
}

fn assignee_arg(assignee: &str) -> Result<String> {
    if assignee.contains(['\n', '\r']) {
        return Err(BridgeError::Invalid("an assignee is one line".into()));
    }
    // `=` keeps a name that starts with `-` the flag's value.
    Ok(format!("--assignee={}", assignee.trim()))
}

/// How long a read of the tracker may take. On a loaded Mac, with bd syncing in the
/// background, a list or show that will succeed can take well over `CALL_TIMEOUT`; the Board
/// and an open task keep showing their last good copy while it runs.
pub const READ_TIMEOUT: Duration = Duration::from_secs(120);

/// How long Yoke waits for `bd github sync`. It holds the swarm lock meanwhile, so a longer
/// wait would hold up every other change to the project's agents.
const GITHUB_SYNC_TIMEOUT: Duration = Duration::from_secs(120);

/// What a sync did: how many issues the Board has after it and, for a GitHub sync, what Beads
/// reported moving each way.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SyncOutcome {
    pub issues: usize,
    pub github: Option<GithubSync>,
    /// bd's `Error:` line from a sync that still finished, such as one issue it couldn't move.
    pub noted: Option<String>,
}

/// The counts `bd github sync` prints on its summary lines; a line it leaves out is 0.
#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct GithubSync {
    pub pulled: usize,
    pub created: usize,
    pub updated: usize,
    pub pushed: usize,
    pub conflicts: usize,
}

/// bd 1.2.2 prints its summary as text even with `--json`: `✓ Pulled 3 issues (2 created,
/// 1 updated)`, `✓ Pushed 4 issues`, `→ Resolved 1 conflicts`. None when it printed no such line,
/// so a run whose summary isn't recognised never reads as one with nothing to move.
fn github_counts(stdout: &str) -> Option<GithubSync> {
    let mut counts = GithubSync::default();
    let mut seen = false;
    for line in stdout.lines().map(str::trim) {
        let words: Vec<&str> = line
            .split(|c: char| c.is_whitespace() || c == '(' || c == ')' || c == ',')
            .filter(|w| !w.is_empty())
            .collect();
        // The number written just before `word`, as in `2 created`.
        let before = |word: &str| {
            words
                .windows(2)
                .find(|w| w[1].starts_with(word))
                .and_then(|w| w[0].parse().ok())
        };
        if let Some(n) = before("issue").filter(|_| line.contains("Pulled ")) {
            (counts.pulled, seen) = (n, true);
            counts.created = before("created").unwrap_or(0);
            counts.updated = before("updated").unwrap_or(0);
        } else if let Some(n) = before("issue").filter(|_| line.contains("Pushed ")) {
            (counts.pushed, seen) = (n, true);
        } else if let Some(n) = before("conflict").filter(|_| line.contains("Resolved ")) {
            (counts.conflicts, seen) = (n, true);
        }
    }
    seen.then_some(counts)
}

/// bd's first `Error:` line, in its own words.
fn error_line(out: &crate::exec::Output) -> Option<String> {
    let text = format!("{}\n{}", out.stderr, out.stdout);
    let line = text.lines().find_map(|l| l.trim().strip_prefix("Error:"))?;
    tidy(line)
}

/// bd's JSON error answer, when stdout is that one value (pretty-printed or not): Some with its
/// text, or Some(None) when its `error` has no text to show. A record about one issue (it names
/// an `id`) isn't an answer about the sync.
fn json_error(stdout: &str) -> Option<Option<String>> {
    let v = serde_json::from_str::<serde_json::Value>(stdout.trim()).ok()?;
    if v.get("id").is_some() {
        return None;
    }
    match v.get("error")? {
        serde_json::Value::Null => None,
        e => Some(e.as_str().and_then(tidy)),
    }
}

/// One trimmed line of at most 200 characters, or None for an empty one.
fn tidy(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut reason: String = line.chars().take(200).collect();
    if line.chars().count() > 200 {
        reason.push('…');
    }
    Some(reason)
}

/// A wait as a person says it: "2 minutes", "1 minute", "3 seconds".
fn spoken(wait: Duration) -> String {
    let (n, unit) = match wait.as_secs() {
        s if s >= 60 && s % 60 == 0 => (s / 60, "minute"),
        s => (s, "second"),
    };
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

fn github_sync(
    b: &KitchenBridge,
    project: &Project,
    wait: Duration,
) -> Result<(Option<GithubSync>, Option<String>)> {
    let argv = bd_argv(project, &["github", "sync", "--json"])?;
    let ran = b.run(&project.kitchen.host, Some(&project.folder), &argv, wait);
    // One that failed or ran out of time can still have written.
    wrote(std::path::Path::new(&project.folder));
    let out = match ran {
        Ok(out) => out,
        Err(BridgeError::Timeout(_)) => {
            return Err(BridgeError::Refused(format!(
                "GitHub sync didn't finish within {}, so Yoke stopped it. Beads may have made some of its changes: press GitHub sync again to finish.",
                spoken(wait)
            )))
        }
        Err(e @ BridgeError::Refused(_)) => return Err(e),
        Err(BridgeError::MissingTool(_)) => {
            return Err(BridgeError::Refused(
                "GitHub sync couldn't find bd for this project. Check that Beads is installed where the project is.".into(),
            ))
        }
        Err(BridgeError::Unreachable(_)) => {
            return Err(BridgeError::Refused(
                "GitHub sync couldn't reach the Mac this project is on. Check that it's on and connected, then try again.".into(),
            ))
        }
        Err(_) => {
            return Err(BridgeError::Refused(
                "GitHub sync didn't finish. Check bd github status, and review any partial changes before trying again.".into(),
            ))
        }
    };
    // A run that exits 0 stops only on an error bd answers as JSON: an `Error:` line about one
    // issue doesn't undo what the rest of the sync moved, and is told beside its counts.
    let stop = if out.success() {
        json_error(&out.stdout)
    } else {
        Some(error_line(&out).or_else(|| json_error(&out.stdout).flatten()))
    };
    if let Some(reason) = stop {
        return Err(BridgeError::Refused(match reason {
            Some(reason) => format!("GitHub sync stopped: {reason}"),
            None => "GitHub sync stopped before it finished. Check bd github status.".into(),
        }));
    }
    Ok((github_counts(&out.stdout), error_line(&out)))
}

/// The Linear Board already writes through. Its sync is a fresh scoped read.
/// GitHub sync is a separate, explicit two-way operation in Beads.
pub(crate) fn sync_project(
    b: &KitchenBridge,
    id: &str,
    tracker: storage::Tasks,
) -> Result<SyncOutcome> {
    sync_within(b, id, tracker, GITHUB_SYNC_TIMEOUT)
}

fn sync_within(
    b: &KitchenBridge,
    id: &str,
    tracker: storage::Tasks,
    wait: Duration,
) -> Result<SyncOutcome> {
    let _guard = b.swarm_lock();
    let project = b.store().get_project(id)?;
    if b.store().storage(id)?.tasks != tracker
        || b.store().dir().join(crate::stop::FILE).try_exists()?
    {
        return Err(BridgeError::Refused(
            "Tracker changed or Yoke stopped. Refresh your Board.".into(),
        ));
    }
    let (github, noted) = if tracker == storage::Tasks::Beads {
        github_sync(b, &project, wait)?
    } else {
        (None, None)
    };
    Ok(SyncOutcome {
        issues: list(b, &project)?.len(),
        github,
        noted,
    })
}

fn bd(b: &KitchenBridge, project: &Project, args: &[&str]) -> Result<String> {
    bd_within(b, project, args, CALL_TIMEOUT)
}

/// `bd`, for a read that only looks: it may run up to `READ_TIMEOUT`.
fn bd_read(b: &KitchenBridge, project: &Project, args: &[&str]) -> Result<String> {
    bd_within(b, project, args, READ_TIMEOUT)
}

fn bd_within(
    b: &KitchenBridge,
    project: &Project,
    args: &[&str],
    timeout: Duration,
) -> Result<String> {
    let argv = bd_argv(project, args)?;
    let out = b.run(&project.kitchen.host, Some(&project.folder), &argv, timeout);
    // One that failed or ran out of time can still have written.
    if !READS.contains(&args[0]) {
        wrote(std::path::Path::new(&project.folder));
    }
    answer(args[0], out?)
}

/// The bd commands this app runs that never write. Any other counts as a write (`wrote`).
const READS: [&str; 9] = [
    "blocked", "comments", "export", "history", "list", "memories", "ready", "show", "where",
];

fn bd_argv(project: &Project, args: &[&str]) -> Result<Vec<String>> {
    if project.folder.is_empty() {
        return Err(BridgeError::Invalid("project has no folder yet".into()));
    }
    Ok(std::iter::once("bd")
        .chain(args.iter().copied())
        .map(String::from)
        .collect())
}

/// bd's stdout, or its first line of complaint when it failed.
fn answer(command: &str, out: crate::exec::Output) -> Result<String> {
    if !out.success() {
        let msg = if out.stderr.trim().is_empty() {
            out.stdout.trim()
        } else {
            out.stderr.trim()
        };
        let first = msg.lines().next().unwrap_or("");
        return Err(BridgeError::Failed(format!("bd {command}: {first}")));
    }
    Ok(out.stdout)
}

/// The JSON array in `bd`'s output, read from the start of a line beginning
/// with `[` up to where the array ends: notice lines before or after it may
/// hold brackets. The first non-empty array that parses wins (a notice like
/// `[] nothing to import` can't hide the real one). `bd` prints nothing (or
/// `null`) when there are no beads. `bd --json` indents its arrays (bd 1.2.2),
/// so a candidate that fails past its first line (or at end of input) was
/// really JSON: the first such error wins over an empty array and over
/// one-line notices that fail at once.
fn parse_array<T: serde::de::DeserializeOwned>(what: &str, stdout: &str) -> Result<Vec<T>> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    let mut deep_err = None;
    let mut shallow_err = None;
    let mut empty = false;
    let mut offset = 0;
    for line in trimmed.split_inclusive('\n') {
        let start = offset + (line.len() - line.trim_start().len());
        offset += line.len();
        if !line.trim_start().starts_with('[') {
            continue;
        }
        let mut values =
            serde_json::Deserializer::from_str(&trimmed[start..]).into_iter::<Vec<T>>();
        match values.next() {
            Some(Ok(v)) if v.is_empty() => empty = true,
            Some(Ok(v)) => return Ok(v),
            Some(Err(e)) if e.line() > 1 || e.is_eof() => {
                deep_err.get_or_insert(e);
            }
            Some(Err(e)) => shallow_err = Some(e),
            None => {}
        }
    }
    if let Some(e) = deep_err {
        return Err(BridgeError::Parse(format!("{what} json: {e}")));
    }
    if empty {
        return Ok(Vec::new());
    }
    Err(match shallow_err {
        Some(e) => BridgeError::Parse(format!("{what} json: {e}")),
        None => BridgeError::Parse(format!("{what}: {}", first_line(trimmed))),
    })
}

fn parse_list(stdout: &str) -> Result<Vec<Bead>> {
    let mut beads: Vec<Bead> = parse_array("bd", stdout)?;
    for bead in &mut beads {
        // Older bd has no `parent` field; the parent-child dependency says the same.
        if bead.parent.is_none() {
            bead.parent = bead
                .dependencies
                .iter()
                .find(|d| d.dep_type == "parent-child" && !d.depends_on_id.is_empty())
                .map(|d| d.depends_on_id.clone());
        }
    }
    Ok(beads)
}

fn parse_comments(stdout: &str) -> Result<Vec<Comment>> {
    parse_array("bd comments", stdout)
}

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

/// Bead ids are `prefix-hash[.n…]`; anything else (a leading `-` above all,
/// which `bd` would read as a flag) is refused.
pub(crate) fn check_bead_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 80
        && !id.starts_with('-')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!("bad bead id: {id:?}")))
    }
}

/// A label Yoke itself adds: lowercase words joined by hyphens.
fn is_label(l: &str) -> bool {
    !l.is_empty()
        && !l.starts_with('-')
        && l.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bead_list_run_dropped_without_an_answer_answers_with_an_error() {
        let run = ListRun::new(None, Default::default());
        drop(Settles(run.clone()));
        assert_eq!(
            run.wait(Duration::ZERO),
            Err(BridgeError::Failed(
                "bd list: ended without an answer".into()
            ))
        );
        let answered = ListRun::new(None, Default::default());
        let settles = Settles(answered.clone());
        answered.finish(Ok("[]".into()));
        drop(settles);
        assert_eq!(answered.wait(Duration::ZERO), Ok("[]".into()));
    }

    #[test]
    fn account_handover_updates_only_the_old_agents_unfinished_tasks() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        assert!(
            transfer_tasks(&rig.bridge, &p, "eng", "eng-moved", || Ok(()))
                .unwrap()
                .is_empty()
        );
        assert!(rig.calls().is_empty());

        std::fs::create_dir(folder.join(".beads")).unwrap();
        std::fs::write(
            root.join("list.json"),
            r#"[
                {"id":"my-project-run","issue_type":"bug","status":"in_progress","assignee":"eng"},
                {"id":"my-project-ask.2","issue_type":"task","status":"blocked","assignee":"eng","labels":["needs-you"]},
                {"id":"my-project-done","issue_type":"task","status":"closed","assignee":"eng"},
                {"id":"my-project-other","issue_type":"task","status":"open","assignee":"qa"},
                {"id":"my-project-epic","issue_type":"epic","status":"open","assignee":"eng"}
            ]"#,
        )
        .unwrap();

        assert_eq!(
            transfer_tasks(&rig.bridge, &p, "eng", "eng-moved", || Ok(())).unwrap(),
            [
                "task-run (bd id my-project-run)",
                "task-ask.2 (bd id my-project-ask.2)"
            ]
        );
        assert_eq!(
            rig.calls(),
            [
                vec!["list", "--assignee=eng", "--limit", "0", "--json"],
                vec![
                    "update",
                    "my-project-run",
                    "my-project-ask.2",
                    "--assignee=eng-moved",
                    "--actor",
                    "Pat",
                ],
            ]
        );
        let stopped = transfer_tasks(&rig.bridge, &p, "eng", "eng-moved", || {
            Err(BridgeError::Refused("Stop is on".into()))
        });
        assert!(matches!(stopped, Err(BridgeError::Refused(_))));
        assert_eq!(
            rig.calls().last().unwrap(),
            &["list", "--assignee=eng", "--limit", "0", "--json"]
        );
    }

    #[test]
    fn last_comments_reads_a_task_again_only_once_its_comment_count_changes() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("activity");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let list = |n: u64| {
            std::fs::write(
                root.join("list.json"),
                format!(
                    r#"[{{"id":"p-a","status":"in_progress","issue_type":"task","comment_count":{n}}},
                        {{"id":"p-quiet","status":"in_progress","issue_type":"task","comment_count":0}}]"#
                ),
            )
            .unwrap()
        };
        let comments = |json: &str| std::fs::write(root.join("comments-p-a.json"), json).unwrap();
        let ids = [
            "p-a".to_string(),
            "p-quiet".to_string(),
            "p-gone".to_string(),
        ];
        let reads = || {
            rig.calls()
                .iter()
                .filter(|c| c.first().map(String::as_str) == Some("comments"))
                .count()
        };

        list(2);
        comments(
            r#"[{"author":"a","text":"x","created_at":"2026-12-17T10:00:00Z"},
                {"author":"b","text":"y","created_at":"2026-12-17T12:30:00Z"}]"#,
        );
        let got = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(got.get("p-a"), Some(&Some("2026-12-17T12:30:00Z".into())));
        assert_eq!(got.len(), 1, "no comments, or not listed: nothing to add");
        assert_eq!(reads(), 1, "a task without comments isn't read");

        last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(reads(), 1, "same count: the time already read stands");

        list(3);
        comments(r#"[{"author":"c","text":"z","created_at":"2026-12-17T14:00:00Z"}]"#);
        let got = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(got.get("p-a"), Some(&Some("2026-12-17T14:00:00Z".into())));
        assert_eq!(reads(), 2);

        // Its comments gone, it is forgotten: the same count later is read afresh.
        list(0);
        assert!(last_comments(&rig.bridge, &p, &ids).unwrap().is_empty());
        list(3);
        last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(reads(), 3);
    }

    #[test]
    fn blocked_comments_reads_a_task_again_only_once_its_comment_count_changes() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("blocked");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let list = |n: u64| {
            std::fs::write(
                root.join("list.json"),
                format!(
                    r#"[{{"id":"p-a","status":"blocked","issue_type":"task","comment_count":{n}}},
                        {{"id":"p-quiet","status":"blocked","issue_type":"task","comment_count":0}}]"#
                ),
            )
            .unwrap()
        };
        let comments = |json: &str| std::fs::write(root.join("comments-p-a.json"), json).unwrap();
        let ids = [
            "p-a".to_string(),
            "p-quiet".to_string(),
            "p-gone".to_string(),
        ];
        let reads = || {
            rig.calls()
                .iter()
                .filter(|c| c.first().map(String::as_str) == Some("comments"))
                .count()
        };

        list(1);
        comments(
            r#"[{"author":"ops","text":"Unblock:\nThe blocker: x","created_at":"2026-12-18T00:34:06Z"}]"#,
        );
        let got = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(
            got["p-a"].as_ref().unwrap()[0].text,
            "Unblock:\nThe blocker: x"
        );
        assert_eq!(
            got["p-quiet"],
            Some(Vec::new()),
            "no comments: empty, without a read"
        );
        assert!(!got.contains_key("p-gone"));
        assert_eq!(reads(), 1);

        blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(reads(), 1, "same count: the comments already read stand");

        blocked_comments(&rig.bridge, &p, &ids[1..]).unwrap();
        blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(reads(), 1, "asking about other tasks forgets nothing");

        list(2);
        comments(
            r#"[{"author":"ops","text":"Unblock:\nThe blocker: x","created_at":"2026-12-18T00:34:06Z"},
                {"author":"ops","text":"Unblock:\nThe blocker: y","created_at":"2026-12-18T05:41:18Z"}]"#,
        );
        let got = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(
            got["p-a"].as_ref().unwrap().last().unwrap().text,
            "Unblock:\nThe blocker: y"
        );
        assert_eq!(reads(), 2, "a new comment is read on the next list");

        // A read that fails answers None, apart from a task that wasn't listed.
        list(3);
        comments("not json");
        let got = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(got.get("p-a"), Some(&None));
        assert!(!got.contains_key("p-gone"));
    }

    /// As after a relaunch: nothing read this run for project `id` is held in memory.
    fn forget_comment_times(id: &str) {
        if let Some(map) = KNOWN.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            map.remove(id);
        }
    }

    #[test]
    fn last_comments_after_a_launch_reads_only_tasks_whose_comments_changed() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("relaunch");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let ids: Vec<String> = (0..60).map(|n| format!("p-{n}")).collect();
        let list = |bumped: usize| {
            let rows: Vec<String> = (0..60)
                .map(|n| {
                    let count = if n == bumped { 3 } else { 2 };
                    format!(r#"{{"id":"p-{n}","status":"in_progress","issue_type":"task","comment_count":{count}}}"#)
                })
                .collect();
            std::fs::write(root.join("list.json"), format!("[{}]", rows.join(","))).unwrap();
        };
        for n in 0..60 {
            std::fs::write(
                root.join(format!("comments-p-{n}.json")),
                format!(r#"[{{"author":"a","text":"x","created_at":"2026-12-17T10:{n:02}:00Z"}}]"#),
            )
            .unwrap();
        }
        let reads = || lines(root, "comments.log");
        let exports = || lines(root, "exports.log");
        list(usize::MAX);
        let first = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(first.len(), 60);
        assert_eq!((exports(), reads()), (1, 0), "all of them in one bd call");

        forget_comment_times(&p.id);
        let warm = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(warm, first, "the saved times stand in for the reads");
        assert_eq!(
            (exports(), reads()),
            (1, 0),
            "a warm start reads no task's comments"
        );

        // Its count moved and its comments can't be read: said so, rather than the old time.
        list(7);
        std::fs::remove_file(root.join("comments-p-7.json")).unwrap();
        let unread = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(unread.len(), 60);
        assert_eq!(unread["p-7"], None);
        assert!(unread.iter().all(|(id, at)| id == "p-7" || at.is_some()));
        assert_eq!((exports(), reads()), (1, 1));

        forget_comment_times(&p.id);
        std::fs::write(
            root.join("comments-p-7.json"),
            r#"[{"author":"a","text":"y","created_at":"2026-12-17T15:00:00Z"}]"#,
        )
        .unwrap();
        let moved = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(moved["p-7"].as_deref(), Some("2026-12-17T15:00:00Z"));
        assert_eq!(
            (exports(), reads()),
            (1, 2),
            "only the task with a new comment is read again"
        );

        // Saved for another folder, the times don't count here.
        forget_comment_times(&p.id);
        let elsewhere = rig.project(crate::store::LOCAL, "chef", root.to_str().unwrap());
        let mut moved_project = elsewhere.clone();
        moved_project.id = p.id.clone();
        last_comments(&rig.bridge, &moved_project, &ids).unwrap();
        assert_eq!((exports(), reads()), (2, 2));
    }

    /// How many lines the stand-in bd's log `name` has. Reads running at once add whole lines.
    fn lines(root: &std::path::Path, name: &str) -> usize {
        std::fs::read_to_string(root.join(name))
            .unwrap_or_default()
            .lines()
            .count()
    }

    fn commented(rig: &crate::bridge::tests::Rig, host: &str) -> Project {
        let folder = rig.dir.path().join("commented");
        std::fs::create_dir_all(&folder).unwrap();
        rig.project(host, "chef", folder.to_str().unwrap())
    }

    /// Lists tasks `p-0`, `p-1`… with these many comments each, the newest of `p-N` saying
    /// `word N`.
    fn set_comments(root: &std::path::Path, counts: &[usize], word: &str) {
        let mut rows = Vec::new();
        for (n, count) in counts.iter().enumerate() {
            rows.push(format!(
                r#"{{"id":"p-{n}","status":"blocked","issue_type":"task","comment_count":{count}}}"#
            ));
            let said: Vec<String> = (1..=*count)
                .map(|c| {
                    let text = if c == *count { word } else { "earlier" };
                    format!(
                        r#"{{"author":"a","text":"{text} {n}","created_at":"2026-12-17T{c:02}:{n:02}:00Z"}}"#
                    )
                })
                .collect();
            std::fs::write(
                root.join(format!("comments-p-{n}.json")),
                format!("[{}]", said.join(",\n")),
            )
            .unwrap();
        }
        std::fs::write(root.join("list.json"), format!("[{}]", rows.join(","))).unwrap();
    }

    fn newest(got: &Option<Vec<Comment>>) -> &str {
        &got.as_ref().unwrap().last().unwrap().text
    }

    #[test]
    fn many_tasks_comments_are_read_in_one_bd_call_that_both_reads_share() {
        for host in [crate::store::LOCAL, "box"] {
            let rig = crate::bridge::tests::Rig::new();
            let root = rig.dir.path();
            let p = commented(&rig, host);
            let ids: Vec<String> = (0..5).map(|n| format!("p-{n}")).collect();
            set_comments(root, &[1, 2, 1, 1, 3], "first");

            let writes = writes_to(std::path::Path::new(&p.folder));
            let said = blocked_comments(&rig.bridge, &p, &ids).unwrap();
            let times = last_comments(&rig.bridge, &p, &ids).unwrap();
            assert!(
                writes_to(std::path::Path::new(&p.folder)) == writes,
                "an export isn't a write, which would have the list read again"
            );
            assert_eq!(lines(root, "exports.log"), 1, "{host}");
            assert_eq!(lines(root, "comments.log"), 0, "{host}");
            assert_eq!(times["p-0"].as_deref(), Some("2026-12-17T01:00:00Z"));
            assert_eq!(times["p-4"].as_deref(), Some("2026-12-17T03:04:00Z"));
            for id in &ids {
                let alone = comments(&rig.bridge, &p, id).unwrap();
                assert_eq!(said[id].as_ref(), Some(&alone), "{host} {id}");
            }

            // New comments a moment later: the shared answer is too old for them.
            set_comments(root, &[2, 3, 2, 1, 3], "second");
            let said = blocked_comments(&rig.bridge, &p, &ids).unwrap();
            assert_eq!(newest(&said["p-0"]), "second 0");
            assert_eq!(newest(&said["p-3"]), "first 3", "its count stands");
            assert_eq!(lines(root, "exports.log"), 2, "{host}");
        }
    }

    #[test]
    fn two_reads_of_many_tasks_at_once_wait_for_one_bd_call() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let p = commented(&rig, crate::store::LOCAL);
        let ids: Vec<String> = (0..4).map(|n| format!("p-{n}")).collect();
        set_comments(root, &[1, 1, 1, 1], "first");
        std::fs::write(root.join("export-delay"), "1").unwrap();
        std::thread::scope(|s| {
            let said = s.spawn(|| blocked_comments(&rig.bridge, &p, &ids).unwrap());
            let times = last_comments(&rig.bridge, &p, &ids).unwrap();
            assert_eq!((said.join().unwrap().len(), times.len()), (4, 4));
        });
        assert_eq!(lines(root, "exports.log"), 1);
    }

    #[test]
    fn a_failed_read_of_many_tasks_keeps_the_comments_held_and_reads_only_two_alone() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let p = commented(&rig, crate::store::LOCAL);
        let ids: Vec<String> = (0..4).map(|n| format!("p-{n}")).collect();
        set_comments(root, &[1, 1, 1, 1], "first");
        blocked_comments(&rig.bridge, &p, &ids).unwrap();
        last_comments(&rig.bridge, &p, &ids).unwrap();

        set_comments(root, &[2, 2, 2, 1], "second");
        std::fs::write(root.join("export-fails"), "").unwrap();
        let said = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(lines(root, "comments.log"), 2);
        assert_eq!(newest(&said["p-1"]), "second 1");
        assert_eq!(said["p-2"], None, "not the old comments as if current");
        assert_eq!(newest(&said["p-3"]), "first 3");
        // The next look goes on from there, so they come in though the export never works.
        let said = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(newest(&said["p-2"]), "second 2");

        // The Board gets the times there are, and is told which task to ask about again.
        let times = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(times["p-0"].as_deref(), Some("2026-12-17T02:00:00Z"));
        assert_eq!(times["p-1"].as_deref(), Some("2026-12-17T02:01:00Z"));
        assert_eq!(times["p-2"], None);
        assert_eq!(times["p-3"].as_deref(), Some("2026-12-17T01:03:00Z"));
        // The same list, once the store answers.
        std::fs::remove_file(root.join("export-fails")).unwrap();
        let times = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(times["p-2"].as_deref(), Some("2026-12-17T02:02:00Z"));

        // A room's snapshot takes the times there are.
        std::fs::write(root.join("export-fails"), "").unwrap();
        set_comments(root, &[3, 3, 3, 1], "third");
        let listed = list(&rig.bridge, &p).unwrap();
        let times = last_comments_in(&rig.bridge, &p, &listed, &ids);
        let read: Vec<_> = times.iter().filter(|(_, at)| at.is_some()).collect();
        assert_eq!(read.len(), 3);
        assert_eq!(times["p-2"], None);

        // Back at the count it was last read at, one that wasn't read answers from what is held.
        set_comments(root, &[3, 3, 2, 1], "unread");
        let runs = (lines(root, "exports.log"), lines(root, "comments.log"));
        let times = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(times["p-2"].as_deref(), Some("2026-12-17T02:02:00Z"));
        assert_eq!(
            (lines(root, "exports.log"), lines(root, "comments.log")),
            runs
        );
    }

    #[test]
    fn one_read_of_many_tasks_answers_others_for_half_a_minute() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let p = commented(&rig, crate::store::LOCAL);
        let ids: Vec<String> = (0..3).map(|n| format!("p-{n}")).collect();
        let age = |by: u64| {
            let mut all = EXPORTS.lock().unwrap();
            let key = format!("{}\n{}\n{}", p.id, p.kitchen.host, p.folder);
            let slot = all.as_mut().unwrap().get_mut(&key).unwrap();
            let mut last = slot.lock().unwrap();
            last.as_mut().unwrap().0 -= Duration::from_secs(by);
        };
        set_comments(root, &[1, 1, 1], "first");
        blocked_comments(&rig.bridge, &p, &ids).unwrap();
        age(20);
        last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(lines(root, "exports.log"), 1);
        forget_comment_times(&p.id);
        std::fs::remove_dir_all(rig.bridge.store().dir().join("comment-times")).unwrap();
        age(11);
        last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(lines(root, "exports.log"), 2);
    }

    #[test]
    fn a_task_the_read_of_many_leaves_out_is_read_alone() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let p = commented(&rig, crate::store::LOCAL);
        let ids: Vec<String> = (0..4).map(|n| format!("p-{n}")).collect();
        set_comments(root, &[1, 1, 1, 1], "first");
        // Closed since the list was read.
        std::fs::write(root.join("closed-p-2"), "").unwrap();
        let said = blocked_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(newest(&said["p-2"]), "first 2");
        assert_eq!(
            std::fs::read_to_string(root.join("comments.log")).unwrap(),
            "p-2\n"
        );
    }

    #[test]
    fn last_comments_follows_a_task_whose_comments_were_deleted() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("fewer");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let ids = ["t-x".to_string()];
        let set = |count: u64, at: &str| {
            std::fs::write(
                root.join("list.json"),
                format!(r#"[{{"id":"t-x","status":"in_progress","issue_type":"task","comment_count":{count}}}]"#),
            )
            .unwrap();
            std::fs::write(
                root.join("comments-t-x.json"),
                format!(r#"[{{"author":"a","text":"x","created_at":"{at}"}}]"#),
            )
            .unwrap();
        };
        let reads = || {
            std::fs::read_to_string(root.join("comments.log"))
                .unwrap_or_default()
                .lines()
                .count()
        };
        set(3, "2026-12-17T12:00:00Z");
        last_comments(&rig.bridge, &p, &ids).unwrap();
        set(2, "2026-12-17T09:00:00Z");
        let got = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(got["t-x"].as_deref(), Some("2026-12-17T09:00:00Z"));
        assert_eq!(reads(), 2);
        last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(reads(), 2, "the lower count, once read, stands");
    }

    #[test]
    fn one_tasks_failed_comment_read_is_told_apart_from_no_comments_and_tried_again() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let p = commented(&rig, crate::store::LOCAL);
        let ids: Vec<String> = (0..4).map(|n| format!("p-{n}")).collect();
        let undated = || {
            let file = root.join("comments-p-3.json");
            std::fs::write(file, r#"[{"author":"a","text":"x"}]"#).unwrap()
        };
        set_comments(root, &[1, 1, 0, 1], "first");
        undated();
        last_comments(&rig.bridge, &p, &ids).unwrap();

        set_comments(root, &[2, 1, 0, 1], "second");
        undated();
        let file = root.join("comments-p-0.json");
        let said = std::fs::read(&file).unwrap();
        std::fs::remove_file(&file).unwrap();
        let times = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(times["p-0"], None, "it has comments that couldn't be read");
        assert_eq!(times["p-1"].as_deref(), Some("2026-12-17T01:01:00Z"));
        assert!(!times.contains_key("p-2"), "it has none");
        assert!(
            !times.contains_key("p-3"),
            "read, but its comment has no time"
        );

        // The same list: only the task that failed is read again.
        std::fs::write(&file, said).unwrap();
        let reads = lines(root, "comments.log");
        let times = last_comments(&rig.bridge, &p, &ids).unwrap();
        assert_eq!(times["p-0"].as_deref(), Some("2026-12-17T02:00:00Z"));
        assert_eq!(lines(root, "comments.log"), reads + 1);
    }

    #[test]
    fn last_comments_reads_several_tasks_at_once() {
        let rig = crate::bridge::tests::Rig::new();
        let root = rig.dir.path();
        let folder = root.join("together");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        std::fs::write(
            root.join("list.json"),
            r#"[{"id":"t-a","status":"in_progress","issue_type":"task","comment_count":1},
                {"id":"t-b","status":"in_progress","issue_type":"task","comment_count":1}]"#,
        )
        .unwrap();
        std::fs::write(root.join("comments-together"), "").unwrap();
        last_comments(&rig.bridge, &p, &["t-a".into(), "t-b".into()]).unwrap();
        assert!(
            !root.join("comments-alone").exists(),
            "each task's comments were read while another's were"
        );
        assert_eq!(lines(root, "comments.log"), 2);
        assert_eq!(lines(root, "exports.log"), 0, "two tasks don't need one");
    }

    #[test]
    fn a_room_snapshot_carries_each_working_tasks_newest_comment_time() {
        let epic = Bead {
            issue_type: "epic".into(),
            ..task("e", "in_progress")
        };
        let beads = vec![
            task("a", "in_progress"),
            task("quiet", "in_progress"),
            task("unread", "in_progress"),
            task("o", "open"),
            epic,
        ];
        let mut asked = Vec::new();
        let v = with_last_comments(beads, |all, ids| {
            assert_eq!(all.len(), 5, "the list itself is handed on, not read again");
            asked = ids.to_vec();
            [
                ("a".to_string(), Some("2026-12-18T05:00:00Z".to_string())),
                ("unread".to_string(), None),
            ]
            .into()
        })
        .unwrap();
        assert_eq!(
            asked,
            ["a", "quiet", "unread"],
            "only in-progress tasks, not epics"
        );
        let at = |id: &str| {
            v.as_array()
                .unwrap()
                .iter()
                .find(|b| b["id"] == id)
                .unwrap()
                .get("last_comment")
                .cloned()
        };
        assert_eq!(at("a"), Some(serde_json::json!("2026-12-18T05:00:00Z")));
        assert_eq!(
            at("quiet"),
            Some(serde_json::Value::Null),
            "a working task without comments says so"
        );
        assert_eq!(
            at("unread"),
            Some(serde_json::json!(false)),
            "one whose comments couldn't be read doesn't pass for one without any"
        );
        assert_eq!(at("o"), None, "only working tasks carry it");
        assert_eq!(at("e"), None);
        // It goes to the room: fitting the list to a frame keeps it.
        let fitted = crate::room::fit_beads(&v);
        let kept = fitted["beads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["id"] == "a")
            .unwrap();
        assert_eq!(kept["last_comment"], "2026-12-18T05:00:00Z");
        // With nothing in progress there is nothing to read.
        with_last_comments(vec![task("o", "open")], |_, _| {
            panic!("read comments for no task")
        })
        .unwrap();
    }

    fn task(id: &str, status: &str) -> Bead {
        serde_json::from_value(serde_json::json!({
            "id": id, "status": status, "issue_type": "task"
        }))
        .unwrap()
    }

    #[test]
    fn only_a_task_with_someone_responsible_may_go_in_progress() {
        let held = |who: &str| Bead {
            assignee: Some(who.into()),
            ..task("a", "open")
        };
        assert!(start_refusal(&task("a", "open")).is_some());
        assert!(
            start_refusal(&held("  ")).is_some(),
            "a blank assignee is nobody"
        );
        assert_eq!(start_refusal(&held("cl-1")), None);
        let epic = Bead {
            issue_type: "epic".into(),
            ..task("e", "open")
        };
        assert_eq!(
            start_refusal(&epic),
            None,
            "an epic's status comes from its tasks"
        );
    }

    #[test]
    fn reopen_and_close_leave_a_task_someone_else_moved_on() {
        let close = Write::Close {
            reason: "Merged in #12".into(),
        };
        let changed = |w: &Write, status, reason| {
            matches!(
                w.still_applies(status, reason),
                Err(BridgeError::Changed(_))
            )
        };
        assert_eq!(Write::Reopen.still_applies("closed", None), Ok(true));
        for status in ["open", "in_progress", "blocked"] {
            assert!(changed(&Write::Reopen, status, None), "{status}");
        }
        assert_eq!(close.still_applies("open", None), Ok(true));
        // Ours, from a try whose answer was lost.
        assert_eq!(
            close.still_applies("closed", Some(" Merged in #12")),
            Ok(false)
        );
        assert!(changed(&close, "closed", Some("Not needed")));
        assert!(changed(&close, "closed", None));
        assert!(changed(&close, "in_progress", None));
        assert!(changed(&close, "blocked", None));
    }

    #[test]
    fn a_bd_close_is_read_before_and_after() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("proj");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let show = |status: &str, reason: &str| {
            std::fs::write(
                rig.dir.path().join("show.json"),
                format!(r#"[{{"id":"r-1","title":"T","status":"{status}","issue_type":"task","close_reason":"{reason}"}}]"#),
            )
            .unwrap()
        };
        let close = Write::Close {
            reason: "Merged in #12".into(),
        };
        let ran = |verb: &str| rig.calls().iter().filter(|c| c[0] == verb).count();

        show("in_progress", "");
        let e = write(&rig.bridge, &p, "r-1", &close, "Pat").unwrap_err();
        assert!(matches!(e, BridgeError::Changed(_)), "{e:?}");
        show("closed", "Not needed");
        let e = write(&rig.bridge, &p, "r-1", &close, "Pat").unwrap_err();
        assert!(matches!(e, BridgeError::Changed(_)), "{e:?}");
        assert_eq!(ran("close"), 0);

        show("open", "");
        write(&rig.bridge, &p, "r-1", &close, "Pat").unwrap();
        assert_eq!(ran("close"), 1);
        assert_eq!(ran("show"), 4, "read again after the close");

        let e = write(&rig.bridge, &p, "r-1", &Write::Reopen, "Pat").unwrap_err();
        assert!(matches!(e, BridgeError::Changed(_)), "{e:?}");
        assert_eq!(ran("update"), 1, "only the close's own label step");
        show("closed", "Merged in #12");
        write(&rig.bridge, &p, "r-1", &Write::Reopen, "Pat").unwrap();
        assert_eq!(ran("update"), 2);
    }

    #[test]
    fn a_bd_close_says_whose_close_the_task_holds() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("proj");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let close = Write::Close {
            reason: "Merged in #12".into(),
        };
        let task = |status: &str, reason: &str| {
            format!(
                r#"[{{"id":"r-1","title":"T","status":"{status}","issue_type":"task","close_reason":"{reason}"}}]"#
            )
        };
        // What the task holds once `bd close` has run, and whether that says it failed.
        let closing = |after: &str, fails: bool| {
            std::fs::write(rig.dir.path().join("show.json"), task("open", "")).unwrap();
            std::fs::write(rig.dir.path().join("show-after-close.json"), after).unwrap();
            let marker = rig.dir.path().join("close-fails");
            if fails {
                std::fs::write(marker, "").unwrap();
            } else {
                let _ = std::fs::remove_file(marker);
            }
            write(&rig.bridge, &p, "r-1", &close, "Pat")
        };
        let ours = task("closed", "Merged in #12");
        assert_eq!(closing(&ours, false), Ok(()));
        assert_eq!(
            closing(&ours, true),
            Ok(()),
            "closed, though bd failed after"
        );
        // bd exits 0 for a task someone else had closed.
        let theirs = closing(&task("closed", "Not needed"), false);
        assert!(matches!(theirs, Err(BridgeError::Changed(_))), "{theirs:?}");
        let refused = closing(&task("open", ""), true);
        assert!(
            matches!(refused, Err(BridgeError::Failed(_))),
            "{refused:?}"
        );
        let unread = closing("not json", false);
        assert!(
            matches!(unread, Err(BridgeError::Unconfirmed(_))),
            "{unread:?}"
        );
    }

    #[test]
    fn moving_a_task_nobody_holds_to_in_progress_is_refused_before_bd_writes() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("proj");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let show = rig.dir.path().join("show.json");
        let start = Write::Status {
            status: "in_progress".into(),
        };
        let updates = || rig.calls().iter().filter(|c| c[0] == "update").count();

        std::fs::write(
            &show,
            r#"[{"id":"r-1","title":"T","status":"open","issue_type":"task"}]"#,
        )
        .unwrap();
        let refused = write(&rig.bridge, &p, "r-1", &start, "Pat");
        assert!(
            matches!(&refused, Err(BridgeError::Refused(why)) if why.contains("Responsible")),
            "{refused:?}"
        );
        assert_eq!(updates(), 0);

        std::fs::write(
            &show,
            r#"[{"id":"r-1","title":"T","status":"open","issue_type":"task","assignee":"cl-1"}]"#,
        )
        .unwrap();
        write(&rig.bridge, &p, "r-1", &start, "Pat").unwrap();
        assert_eq!(updates(), 1);

        // Other moves don't ask who holds the task.
        std::fs::remove_file(&show).unwrap();
        let back = Write::Status {
            status: "open".into(),
        };
        write(&rig.bridge, &p, "r-1", &back, "Pat").unwrap();
        assert_eq!(updates(), 2);
    }

    /// A held epic is often assigned, in progress or blocked, so not in `bd ready`'s list: the
    /// ready work is checked against the epic list too.
    #[test]
    fn ready_work_leaves_out_a_task_whose_held_epic_is_not_itself_ready() {
        let held = Bead {
            issue_type: "epic".into(),
            labels: vec!["one-reading".into()],
            ..task("e", "in_progress")
        };
        let under = Bead {
            parent: Some("e".into()),
            ..task("a", "open")
        };
        let free = task("b", "open");
        let kept = without_held(vec![under.clone(), free.clone()], &[held]);
        assert_eq!(kept, vec![free.clone()]);
        assert_eq!(
            without_held(vec![under.clone(), free.clone()], &[]).len(),
            2
        );
    }

    /// The hold may sit on a task whose child tasks wait with it: the parents are read from
    /// every open bead, not only the epics, which is all `bd list --type epic` returns.
    #[test]
    fn ready_work_leaves_out_a_task_under_a_task_held_for_one_reading() {
        let rig = crate::bridge::tests::Rig::new();
        let path = rig.dir.path().join("kitchen");
        let script = std::fs::read_to_string(&path).unwrap();
        let needle = "case \"$1\" in\n  instructions)";
        assert_eq!(script.matches(needle).count(), 1);
        let replacement = "case \"$1\" in\n  ready) echo '[{\"id\":\"a\",\"status\":\"open\",\"issue_type\":\"task\",\"parent\":\"p\"},{\"id\":\"b\",\"status\":\"open\",\"issue_type\":\"task\"}]' ;;\n  list) case \" $* \" in *\" --type epic \"*) echo '[]'; exit 0 ;; esac\n    echo '[{\"id\":\"p\",\"status\":\"in_progress\",\"issue_type\":\"task\",\"labels\":[\"one-reading\"]},{\"id\":\"a\",\"status\":\"open\",\"issue_type\":\"task\",\"parent\":\"p\"},{\"id\":\"b\",\"status\":\"open\",\"issue_type\":\"task\"}]' ;;\n  instructions)";
        std::fs::write(&path, script.replacen(needle, replacement, 1)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let ids: Vec<String> = ready_work(&rig.bridge, &p)
            .unwrap()
            .into_iter()
            .map(|b| b.id)
            .collect();
        assert_eq!(ids, ["b"]);
    }

    #[test]
    fn ready_among_a_projects_tasks_is_a_split_tasks_children_and_not_the_task() {
        let child = Bead {
            parent: Some("a".into()),
            ..task("a.1", "open")
        };
        let ready = ready_among(&[task("a", "open"), child.clone(), task("b", "open")]);
        assert_eq!(ready, [child, task("b", "open")]);
    }

    /// bd calls a parent ready, and leaves its blocked child out of the same list.
    #[test]
    fn ready_work_leaves_out_a_task_whose_open_child_is_not_itself_ready() {
        let rig = crate::bridge::tests::Rig::new();
        let path = rig.dir.path().join("kitchen");
        let script = std::fs::read_to_string(&path).unwrap();
        let needle = "case \"$1\" in\n  instructions)";
        assert_eq!(script.matches(needle).count(), 1);
        let ready = r#"{"id":"a","status":"open","issue_type":"task"},{"id":"b","status":"open","issue_type":"task"}"#;
        let child = r#"{"id":"a.1","status":"blocked","issue_type":"task","parent":"a"}"#;
        let replacement = format!("case \"$1\" in\n  ready) echo '[{ready}]' ;;\n  list) echo '[{ready},{child}]' ;;\n  instructions)");
        std::fs::write(&path, script.replacen(needle, &replacement, 1)).unwrap();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let ids: Vec<String> = ready_work(&rig.bridge, &p)
            .unwrap()
            .into_iter()
            .map(|b| b.id)
            .collect();
        assert_eq!(ids, ["b"]);
    }

    /// The one-reading hold may sit on an epic alone: every task under it waits with it.
    #[test]
    fn a_task_under_an_epic_held_for_one_reading_is_not_ready_work() {
        let held = Bead {
            issue_type: "epic".into(),
            labels: vec!["one-reading".into()],
            ..task("e", "open")
        };
        let sub = Bead {
            issue_type: "epic".into(),
            parent: Some("e".into()),
            ..task("s", "open")
        };
        let child = Bead {
            parent: Some("e".into()),
            ..task("a", "open")
        };
        let grandchild = Bead {
            parent: Some("s".into()),
            ..task("b", "open")
        };
        assert!(!clear_to_take(&child, &[held.clone(), child.clone()]));
        assert!(held_for_one_reading(
            &grandchild,
            &[held.clone(), sub.clone(), grandchild.clone()]
        ));
        let released = Bead {
            labels: vec![],
            ..held
        };
        assert!(clear_to_take(&child, &[released, child.clone()]));
        // A parent loop ends instead of spinning.
        let a = Bead {
            parent: Some("b".into()),
            ..task("a", "open")
        };
        let b = Bead {
            parent: Some("a".into()),
            issue_type: "epic".into(),
            ..task("b", "open")
        };
        assert!(!held_for_one_reading(&a, &[a.clone(), b]));
    }

    #[test]
    fn memories_read_with_their_priority_highest_first_and_skip_bds_own_fields() {
        let out = "notice: something\n{\n  \"zeta\": \"[P0] never idle\",\n  \"alpha\": \"plain\",\n  \"mid\": \"[P2]keep [P1] inside\",\n  \"schema_version\": 1\n}\n";
        let m = parse_memories(out).unwrap();
        let got: Vec<(&str, &str, Option<u8>)> = m
            .iter()
            .map(|m| (m.key.as_str(), m.text.as_str(), m.priority))
            .collect();
        assert_eq!(
            got,
            vec![
                ("zeta", "never idle", Some(0)),
                ("mid", "keep [P1] inside", Some(2)),
                ("alpha", "plain", None)
            ]
        );
        assert!(parse_memories("").unwrap().is_empty());
    }

    fn pat(message: Option<&str>) -> Said {
        Said {
            by: "Pat".into(),
            // 2026-12-13 01:20 UTC.
            at: 1_797_124_800_000,
            message: message.map(String::from),
        }
    }

    #[test]
    fn a_memory_is_saved_with_its_priority_in_front_its_human_behind_and_text_that_cant_be_a_flag()
    {
        assert_eq!(
            remember_args(
                "deploys-no-approval",
                " [P3] -deploy, verify ",
                Some(1),
                Some(&pat(Some("01JX9"))),
                "Sam"
            )
            .unwrap(),
            [
                "remember",
                "--key",
                "deploys-no-approval",
                "--actor",
                "Sam",
                "--",
                "[P1] -deploy, verify (said by Pat, 2026-12-13 01:20 UTC, yoke message 01JX9)"
            ]
        );
        // A trailer typed or pasted into the text is replaced by the memory's own, not stacked.
        assert_eq!(
            remember_args(
                "k",
                "plain (said by Eve, 2020-01-01 00:00 UTC)",
                None,
                Some(&pat(None)),
                "Sam"
            )
            .unwrap()
            .last()
            .unwrap(),
            "plain (said by Pat, 2026-12-13 01:20 UTC)"
        );
        let p = pat(None);
        assert!(remember_args("Bad Key", "x", None, Some(&p), "Sam").is_err());
        assert!(remember_args("-k", "x", None, Some(&p), "Sam").is_err());
        // A key the chat couldn't show as a pill can't be saved either.
        for bad in ["a-", "a.", "_a", &"a".repeat(101)] {
            assert!(
                remember_args(bad, "x", None, Some(&p), "Sam").is_err(),
                "{bad}"
            );
        }
        assert!(remember_args("2026-plan.v2", "x", None, Some(&p), "Sam").is_ok());
        assert!(remember_args("k", "[P1] ", None, Some(&p), "Sam").is_err());
        assert!(remember_args(
            "k",
            "(said by Eve, 2020-01-01 00:00 UTC)",
            None,
            Some(&p),
            "Sam"
        )
        .is_err());
        assert!(remember_args("k", "x", Some(5), Some(&p), "Sam").is_err());
    }

    #[test]
    fn an_edit_keeps_the_human_a_memory_names_and_a_new_or_unnamed_one_is_the_hosts() {
        let saved = vec![
            SavedMemory {
                key: "deploys".into(),
                text: "x".into(),
                priority: None,
                said: Some(pat(Some("01JX9"))),
            },
            SavedMemory {
                key: "old".into(),
                text: "y".into(),
                priority: None,
                said: None,
            },
        ];
        let now = 1_797_124_859_000;
        assert_eq!(credit(&saved, "deploys", "Sam", now), pat(Some("01JX9")));
        let sam = Said {
            by: "Sam".into(),
            at: 1_797_124_800_000,
            message: None,
        };
        assert_eq!(credit(&saved, "old", "Sam", now), sam);
        assert_eq!(credit(&saved, "new", "Sam", now), sam);
    }

    #[test]
    fn a_memory_is_deleted_by_its_key_and_restored_with_the_human_it_came_from() {
        assert_eq!(
            forget_args("deploys-no-approval", "Sam").unwrap(),
            ["forget", "deploys-no-approval", "--actor", "Sam"]
        );
        for bad in ["-k", "--help", "Bad Key", ""] {
            assert!(forget_args(bad, "Sam").is_err(), "{bad:?}");
        }
        let saved = parse_memories(r#"{"deploys": "[P1] Deploy without waiting. (said by Pat, 2026-12-13 01:20 UTC, yoke message 01JX9)", "old": "No trailer"}"#).unwrap();
        assert!(find(&saved, "gone").is_err());
        // Restoring writes back what the memory said, as bd held it before.
        let deploys = find(&saved, "deploys").unwrap();
        let args = remember_args(
            &deploys.key,
            &deploys.text,
            deploys.priority,
            deploys.said.as_ref(),
            "Sam",
        )
        .unwrap();
        assert_eq!(
            args.last().unwrap(),
            "[P1] Deploy without waiting. (said by Pat, 2026-12-13 01:20 UTC, yoke message 01JX9)"
        );
        // One that named nobody comes back naming nobody, not the host who pressed Undo.
        let old = find(&saved, "old").unwrap();
        let args =
            remember_args(&old.key, &old.text, old.priority, old.said.as_ref(), "Sam").unwrap();
        assert_eq!(args.last().unwrap(), "No trailer");
    }

    #[test]
    fn a_memory_reads_with_who_it_came_from() {
        let out = r#"{"deploys": "[P1] Deploy without waiting. (said by Pat, 2026-12-13 01:20 UTC, yoke message 01JX9)", "old": "No trailer"}"#;
        let m = parse_memories(out).unwrap();
        assert_eq!(
            (m[0].text.as_str(), m[0].said.clone()),
            ("Deploy without waiting.", Some(pat(Some("01JX9"))))
        );
        assert_eq!(
            (m[1].text.as_str(), m[1].said.clone()),
            ("No trailer", None)
        );
    }

    #[test]
    fn an_assignee_is_set_as_one_argument_and_empty_takes_it_off() {
        let assign = |who: &str| {
            write_args(
                "b-1",
                &Write::Assignee {
                    assignee: who.into(),
                },
                "Pat",
            )
        };
        assert_eq!(
            assign("  Sam Lee ").unwrap(),
            ["update", "b-1", "--assignee=Sam Lee", "--actor", "Pat"]
        );
        // A name that looks like a flag stays the flag's value.
        assert_eq!(
            assign("--status").unwrap(),
            ["update", "b-1", "--assignee=--status", "--actor", "Pat"]
        );
        assert_eq!(
            assign(" ").unwrap(),
            ["update", "b-1", "--assignee=", "--actor", "Pat"]
        );
        assert!(assign("Sam\nLee").is_err());
    }

    #[test]
    fn closing_uses_close_before_removing_needs_you() {
        let commands = write_commands(
            "b-1",
            &Write::Status {
                status: "closed".into(),
            },
            "Pat",
        )
        .unwrap();
        assert_eq!(
            commands,
            vec![
                vec!["close", "b-1", "--actor", "Pat"],
                vec![
                    "update",
                    "b-1",
                    "--remove-label",
                    "needs-you",
                    "--actor",
                    "Pat"
                ]
            ]
        );
    }

    #[test]
    fn moving_out_of_blocked_clears_needs_you_with_the_status() {
        for status in ["open", "in_progress"] {
            let args = write_args(
                "b-1",
                &Write::Status {
                    status: status.into(),
                },
                "Pat",
            )
            .unwrap();
            assert!(args
                .windows(2)
                .any(|pair| pair == ["--remove-label", "needs-you"]));
        }
        let args = write_args(
            "b-1",
            &Write::Status {
                status: "blocked".into(),
            },
            "Pat",
        )
        .unwrap();
        assert!(!args.iter().any(|arg| arg == "--remove-label"));
    }

    #[test]
    fn a_label_write_adds_one_lowercase_label() {
        let w = |l: &str| Write::Label { label: l.into() };
        assert_eq!(
            write_args("b-1", &w("canvas"), "Pat").unwrap(),
            ["update", "b-1", "--add-label", "canvas", "--actor", "Pat"]
        );
        for bad in ["", "-x", "Canvas", "a,b", "a b"] {
            assert!(write_args("b-1", &w(bad), "Pat").is_err(), "{bad:?}");
        }
    }

    /// Trimmed from `bd list --json --all` (bd 1.2.2).
    const LIST: &str = r#"[
      {"id":"demo-b14","title":"Grok route","description":"Send via plow","status":"open","priority":2,
       "issue_type":"task","owner":"x@example.com","created_at":"2026-12-11T06:34:29Z",
       "dependencies":[{"issue_id":"demo-b14","depends_on_id":"demo-bx9.1","type":"blocks","metadata":"{}"}],
       "dependency_count":1,"comment_count":1},
      {"id":"demo-bx9.3","title":"Card detail","status":"open","issue_type":"task","labels":["stalled"],
       "dependencies":[{"issue_id":"demo-bx9.3","depends_on_id":"demo-bx9","type":"parent-child"}],
       "parent":"demo-bx9"},
      {"id":"demo-bx9.1","title":"Columns","status":"closed","issue_type":"task","closed_at":"2026-12-11T06:34:30Z",
       "close_reason":"Merged in #12","dependencies":[{"issue_id":"demo-bx9.1","depends_on_id":"demo-bx9","type":"parent-child"}]},
      {"id":"demo-bx9","title":"Board view","status":"open","issue_type":"epic","assignee":"eng1"}
    ]"#;

    #[test]
    fn list_parses_bd_json() {
        let beads = parse_list(LIST).unwrap();
        assert_eq!(beads.len(), 4);
        assert_eq!(beads[0].dependencies[0].dep_type, "blocks");
        assert_eq!(beads[0].dependencies[0].depends_on_id, "demo-bx9.1");
        assert_eq!(beads[1].labels, vec!["stalled"]);
        assert_eq!(beads[3].issue_type, "epic");
        assert_eq!(beads[3].assignee.as_deref(), Some("eng1"));
        assert_eq!(beads[2].close_reason.as_deref(), Some("Merged in #12"));
        let deferred =
            parse_list(r#"[{"id":"d-1","status":"open","defer_until":"2026-12-19T00:00:00Z"}]"#)
                .unwrap();
        assert_eq!(
            deferred[0].defer_until.as_deref(),
            Some("2026-12-19T00:00:00Z")
        );
        assert_eq!(beads[0].close_reason, None);
    }

    #[test]
    fn parent_falls_back_to_parent_child_dependency() {
        let beads = parse_list(LIST).unwrap();
        assert_eq!(beads[1].parent.as_deref(), Some("demo-bx9"));
        assert_eq!(beads[2].parent.as_deref(), Some("demo-bx9"));
        assert_eq!(beads[0].parent, None);
    }

    #[test]
    fn list_tolerates_notices_and_empty_output() {
        let noisy = format!("Note: auto-import ran\n{LIST}\n");
        assert_eq!(parse_list(&noisy).unwrap().len(), 4);
        let bracketed = format!("Note: [auto-import] ran\n{LIST}\n");
        assert_eq!(parse_list(&bracketed).unwrap().len(), 4);
        let leading = format!("[warn] auto-import skipped\n{LIST}\n");
        assert_eq!(parse_list(&leading).unwrap().len(), 4);
        let trailing = format!("{LIST}\nHint: run sync [recommended]\n");
        assert_eq!(parse_list(&trailing).unwrap().len(), 4);
        // A broken array reports serde's reason, not just bd's first line.
        let broken = parse_list("[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(broken.to_string().contains("bd json:"), "{broken}");
        let behind = parse_list("[warn] auto-import skipped\n[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(behind.to_string().contains("EOF while parsing"), "{behind}");
        let empty_notice = format!("[] nothing to import\n{LIST}\n");
        assert_eq!(parse_list(&empty_notice).unwrap().len(), 4);
        assert!(parse_list("[]\n").unwrap().is_empty());
        assert!(parse_list("[]\n[hint] run bd sync\n").unwrap().is_empty());
        let masked = parse_list("[] nothing to import\n[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(masked.to_string().contains("EOF while parsing"), "{masked}");
        let hinted = parse_list("[\n  {\"id\": \"a\",\n[hint] run bd sync\n").unwrap_err();
        assert!(!hinted.to_string().contains("line 1 column 2"), "{hinted}");
        assert!(hinted.to_string().contains("line 3"), "{hinted}");
        assert!(parse_list("").unwrap().is_empty());
        assert!(parse_list("null\n").unwrap().is_empty());
        assert!(parse_list("[]").unwrap().is_empty());
        assert!(matches!(
            parse_list("Error: no beads database found"),
            Err(BridgeError::Parse(_))
        ));
    }

    #[test]
    fn show_shape_parses_as_a_bead() {
        // `bd show --json` lists dependencies as full beads, not edges.
        let show = r#"[{"id":"demo-b14","title":"Grok route","status":"open",
            "dependencies":[{"id":"demo-bx9.1","title":"Columns","status":"closed","dependency_type":"blocks"}]}]"#;
        let b = parse_list(show).unwrap();
        assert_eq!(b[0].title, "Grok route");
        assert_eq!(b[0].parent, None);
    }

    #[test]
    fn comments_parse() {
        let c = parse_comments(r#"[{"id":"01a","issue_id":"demo-b14","author":"DROdio","text":"first note","created_at":"2026-12-11T06:34:31Z"}]"#).unwrap();
        assert_eq!(c[0].author, "DROdio");
        assert_eq!(c[0].text, "first note");
        assert!(parse_comments("").unwrap().is_empty());
    }

    /// Live check against a real beads folder on this Mac:
    /// `YOKE_BEADS_DIR=/path cargo test live_bd -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_bd_list_and_show() {
        let folder = std::env::var("YOKE_BEADS_DIR").expect("YOKE_BEADS_DIR");
        let dir = tempfile::tempdir().unwrap();
        let b = KitchenBridge::open(crate::store::Store::new(dir.path().to_path_buf()));
        let p = Project {
            id: "live".into(),
            name: "live".into(),
            folder,
            kitchen: crate::store::KitchenRef {
                host: crate::store::LOCAL.into(),
                name: String::new(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        let beads = list(&b, &p).unwrap();
        for x in &beads {
            println!(
                "{} [{}] {} {:?} parent={:?}",
                x.id, x.status, x.title, x.labels, x.parent
            );
        }
        assert!(!beads.is_empty());
        let d = show(&b, &p, &beads[0].id).unwrap();
        println!("show {}: {} comments", d.bead.id, d.comments.len());
    }

    #[test]
    fn writes_become_bd_commands_under_the_actor() {
        let w = |w: Write| write_args("yoke-5si.6", &w, "Pat").map(|a| a.join(" "));
        assert_eq!(
            w(Write::Title {
                title: " New name ".into()
            })
            .unwrap(),
            "update yoke-5si.6 --title=New name --actor Pat"
        );
        // A comment's text may start with a dash: it comes after `--`.
        assert_eq!(
            w(Write::Comment { text: "-x".into() }).unwrap(),
            "comment yoke-5si.6 --actor Pat -- -x"
        );
        assert_eq!(
            w(Write::Status {
                status: "closed".into()
            })
            .unwrap(),
            "close yoke-5si.6 --actor Pat"
        );
        assert_eq!(
            w(Write::Status {
                status: "open".into()
            })
            .unwrap(),
            "update yoke-5si.6 --status open --remove-label needs-you --actor Pat"
        );
        assert_eq!(
            write_args(
                "yoke-5si.6",
                &Write::Close {
                    reason: "Merged in #12".into()
                },
                "Pat"
            )
            .unwrap(),
            [
                "close",
                "yoke-5si.6",
                "--reason=Merged in #12",
                "--actor",
                "Pat"
            ]
        );
        assert!(w(Write::Close { reason: " ".into() }).is_err());
        // A title may start with a dash: it rides in the same argument as its flag.
        assert_eq!(
            write_args("yoke-5si.6", &Write::Title { title: "-x".into() }, "Pat").unwrap(),
            ["update", "yoke-5si.6", "--title=-x", "--actor", "Pat"]
        );
        assert!(w(Write::Status {
            status: "--json".into()
        })
        .is_err());
        assert!(w(Write::Title { title: "  ".into() }).is_err());
        assert!(w(Write::Comment { text: "".into() }).is_err());
        assert!(write_args(
            "--all",
            &Write::Status {
                status: "open".into()
            },
            "Pat"
        )
        .is_err());
    }

    #[test]
    fn rank_comes_from_metadata() {
        let list = r#"[
          {"id":"a","issue_type":"epic","metadata":{"rank":2,"team":"x"}},
          {"id":"b","issue_type":"epic","metadata":"{\"rank\":\"3\"}"},
          {"id":"c","issue_type":"epic","metadata":{"team":"x"}},
          {"id":"d","issue_type":"epic"},
          {"id":"e","issue_type":"epic","metadata":{"rank":0}},
          {"id":"f","issue_type":"epic","metadata":{"rank":1.5}},
          {"id":"g","issue_type":"epic","metadata":null}
        ]"#;
        let ranks: Vec<_> = parse_list(list).unwrap().iter().map(|b| b.rank).collect();
        assert_eq!(ranks, [Some(2), Some(3), None, None, None, None, None]);
        // What the board and a guest's snapshot read is `rank`, not bd's whole metadata.
        let out = serde_json::to_value(&parse_list(list).unwrap()[0]).unwrap();
        assert_eq!(out["rank"], 2);
        assert!(out.get("metadata").is_none());
    }

    #[test]
    fn rank_writes_set_or_clear_the_metadata_key() {
        let w = |rank| write_args("yoke-a1d", &Write::Rank { rank }, "Pat").map(|a| a.join(" "));
        assert_eq!(
            w(Some(3)).unwrap(),
            "update yoke-a1d --set-metadata rank=3 --actor Pat"
        );
        assert_eq!(
            w(None).unwrap(),
            "update yoke-a1d --unset-metadata rank --actor Pat"
        );
        assert!(w(Some(0)).is_err());
        let json: Write = serde_json::from_str(r#"{"kind":"rank","rank":4}"#).unwrap();
        assert_eq!(json, Write::Rank { rank: Some(4) });
        let clear: Write = serde_json::from_str(r#"{"kind":"rank","rank":null}"#).unwrap();
        assert_eq!(clear, Write::Rank { rank: None });
    }

    #[test]
    fn bead_ids_are_checked() {
        assert!(check_bead_id("yoke-7k2.4").is_ok());
        assert!(check_bead_id("beads-demo-bx9").is_ok());
        assert!(check_bead_id("--json").is_err());
        assert!(check_bead_id("a b").is_err());
        assert!(check_bead_id("a;rm").is_err());
        assert!(check_bead_id("").is_err());
    }

    #[test]
    fn field_changes_are_this_beads_with_who_and_when() {
        let out = concat!(
            r#"{"id":"int-1","kind":"field_change","created_at":"2026-12-11T16:48:06Z","actor":"otter","issue_id":"yoke-a","extra":{"field":"status","new_value":"in_progress","old_value":"open"}}"#,
            "\n",
            // A child whose id starts with the same text, and another kind of line, are left out.
            r#"{"id":"int-2","kind":"field_change","created_at":"2026-12-11T16:49:00Z","actor":"otter","issue_id":"yoke-a.1","extra":{"field":"status","new_value":"closed","old_value":"open"}}"#,
            "\n",
            r#"{"id":"int-3","kind":"llm_call","created_at":"2026-12-11T16:50:00Z","actor":"otter","issue_id":"yoke-a"}"#,
            "\n",
            r#"{"id":"int-4","kind":"field_change","created_at":"2026-12-11T22:54:25Z","actor":"DROdio","issue_id":"yoke-a","extra":{"field":"priority","new_value":1,"old_value":"2"}}"#,
            "\n",
            r#"{"id":"int-5","kind":"field_change","created_at":"2026-12-12T22:22:01Z","actor":"DROdio","issue_id":"yoke-a","extra":{"field":"assignee","new_value":"","old_value":"otter","reason":"released"}}"#,
            "\n",
            "not json\n",
        );
        let at = |s: &str| s.to_string();
        assert_eq!(
            parse_field_changes(out, "yoke-a"),
            vec![
                FieldChange {
                    at: at("2026-12-11T16:48:06Z"),
                    by: at("otter"),
                    field: at("status"),
                    before: Some(at("open")),
                    after: Some(at("in_progress")),
                    reason: None
                },
                FieldChange {
                    at: at("2026-12-11T22:54:25Z"),
                    by: at("DROdio"),
                    field: at("priority"),
                    before: Some(at("2")),
                    after: Some(at("1")),
                    reason: None
                },
                FieldChange {
                    at: at("2026-12-12T22:22:01Z"),
                    by: at("DROdio"),
                    field: at("assignee"),
                    before: Some(at("otter")),
                    after: None,
                    reason: Some(at("released"))
                },
            ]
        );
    }

    #[test]
    fn every_change_comes_from_bds_audit_events() {
        // As `bd history ID --events --json` prints them (bd 1.3 and later).
        let events: Vec<serde_json::Value> = serde_json::from_str(
            r#"[
  {"id":"e1","issue_id":"yoke-a","event_type":"created","actor":"jasper","created_at":"2026-12-17T14:23:26-08:00"},
  {"id":"e2","issue_id":"yoke-a","event_type":"label_added","actor":"jasper","comment":"Added label: size:S","created_at":"2026-12-17T14:23:26-08:00"},
  {"id":"e3","issue_id":"yoke-a","event_type":"claimed","actor":"otter","old_value":"{\"id\":\"yoke-a\",\"status\":\"open\",\"priority\":2}","new_value":"{\"assignee\":\"otter\",\"status\":\"in_progress\"}","created_at":"2026-12-17T14:31:20-08:00"},
  {"id":"e4","issue_id":"yoke-a","event_type":"status_changed","actor":"otter","old_value":"{\"id\":\"yoke-a\",\"status\":\"in_progress\",\"priority\":2,\"assignee\":\"otter\"}","new_value":"{\"status\":\"blocked\"}","created_at":"2026-12-17T14:40:00-08:00"},
  {"id":"e5","issue_id":"yoke-a","event_type":"label_removed","actor":"yoke-pump","comment":"Removed label: size:S","created_at":"2026-12-17T15:00:00-08:00"},
  {"id":"e6","issue_id":"yoke-a","event_type":"label_renamed","actor":"robin","old_value":"size:M","new_value":"size:L","comment":"Renamed label: 'size:M' to 'size:L'","created_at":"2026-12-17T15:05:00-08:00"},
  {"id":"e7","issue_id":"yoke-a","event_type":"label_added","actor":"x","comment":"something else","created_at":"2026-12-17T15:06:00-08:00"},
  {"id":"e8","issue_id":"yoke-a","event_type":"updated","actor":"DROdio","old_value":"{\"status\":\"blocked\",\"priority\":2,\"assignee\":\"otter\"}","new_value":"{\"priority\":1,\"assignee\":\"\",\"title\":\"t\"}","created_at":"2026-12-17T15:10:00-08:00"},
  {"id":"e9","issue_id":"yoke-a","event_type":"updated","actor":"DROdio","old_value":"{\"priority\":1}","new_value":"{\"priority\":1,\"title\":\"u\"}","created_at":"2026-12-17T15:11:00-08:00"},
  {"id":"e10","issue_id":"yoke-a","event_type":"closed","actor":"otter","new_value":"Shipped in #9","created_at":"2026-12-17T16:00:00-08:00"},
  {"id":"e11","issue_id":"yoke-a","event_type":"reopened","actor":"robin","new_value":"not fixed","created_at":"2026-12-17T16:30:00-08:00"},
  {"id":"e12","issue_id":"yoke-a","event_type":"closed","actor":"ana","old_value":"{\"status\":\"open\",\"priority\":1}","new_value":"{\"status\":\"closed\"}","created_at":"2026-12-17T17:00:00-08:00"}
]"#,
        )
        .unwrap();
        let change = |at: &str,
                      by: &str,
                      field: &str,
                      before: Option<&str>,
                      after: Option<&str>,
                      reason: Option<&str>| FieldChange {
            at: format!("2026-12-17T{at}-08:00"),
            by: by.into(),
            field: field.into(),
            before: before.map(Into::into),
            after: after.map(Into::into),
            reason: reason.map(Into::into),
        };
        assert_eq!(
            parse_events(&events),
            vec![
                change("14:23:26", "jasper", "label", None, Some("size:S"), None),
                // One row for a claim, not also its status and assignee.
                change("14:31:20", "otter", "claim", None, Some("otter"), None),
                change(
                    "14:40:00",
                    "otter",
                    "status",
                    Some("in_progress"),
                    Some("blocked"),
                    None
                ),
                change("15:00:00", "yoke-pump", "label", Some("size:S"), None, None),
                change(
                    "15:05:00",
                    "robin",
                    "label",
                    Some("size:M"),
                    Some("size:L"),
                    None
                ),
                change("15:10:00", "DROdio", "priority", Some("2"), Some("1"), None),
                change("15:10:00", "DROdio", "assignee", Some("otter"), None, None),
                change(
                    "16:00:00",
                    "otter",
                    "status",
                    None,
                    Some("closed"),
                    Some("Shipped in #9")
                ),
                change(
                    "16:30:00",
                    "robin",
                    "status",
                    Some("closed"),
                    Some("open"),
                    None
                ),
                change(
                    "17:00:00",
                    "ana",
                    "status",
                    Some("open"),
                    Some("closed"),
                    None
                ),
            ]
        );
    }

    #[test]
    fn changes_come_from_bds_events_and_from_interactions_only_when_bd_refuses_them() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("interactions.jsonl"),
            "{\"kind\":\"field_change\",\"created_at\":\"2026-12-17T10:00:00Z\",\"actor\":\"ana\",\"issue_id\":\"t-3\",\"extra\":{\"field\":\"priority\",\"old_value\":\"2\",\"new_value\":\"1\"}}\n",
        )
        .unwrap();
        // A stand-in bd counts each call; `where` names the folder, `history` answers with
        // `answer`: events, a refusal or a failure.
        let (calls, answer) = (tmp.path().join("calls"), tmp.path().join("answer"));
        let bd = tmp.path().join("bd");
        std::fs::write(
            &bd,
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\nif [ \"$1\" = where ]; then echo '{{\"path\": \"{}\"}}'; exit 0; fi\n. '{}'\n",
                calls.display(),
                tmp.path().display(),
                answer.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
        let answer_with = |script: &str| std::fs::write(&answer, script).unwrap();
        let asked = || {
            std::fs::read_to_string(&calls)
                .unwrap_or_default()
                .lines()
                .filter(|l| l.starts_with("history"))
                .count()
        };
        let home = tempfile::tempdir().unwrap();
        let b = KitchenBridge::open(crate::store::Store::new(home.path().to_path_buf()));
        b.set_tool("bd", Some(bd.to_str().unwrap())).unwrap();
        let p = Project {
            id: "p".into(),
            name: "p".into(),
            folder: tmp.path().to_str().unwrap().into(),
            kitchen: crate::store::KitchenRef {
                host: crate::store::LOCAL.into(),
                name: String::new(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        let long = Duration::from_secs(600);
        let read = |ask_again| {
            changes_within(&b, &p, "t-3", ask_again).map(|c| {
                c.into_iter()
                    .map(|c| format!("{} {}", c.by, c.field))
                    .collect::<Vec<_>>()
            })
        };
        // bd answers: its events alone, not interactions.jsonl as well.
        answer_with(
            r#"echo '[{"event_type":"updated","actor":"ben","old_value":"{\"priority\":2}","new_value":"{\"priority\":0}","created_at":"2026-12-17T11:00:00Z"}]'"#,
        );
        assert_eq!(read(long).unwrap(), ["ben priority"]);
        assert_eq!(asked(), 1);
        // A failed read is the caller's to show, and is asked again next time.
        answer_with("echo 'Error: database is locked' >&2; exit 1\n");
        assert!(read(long).is_err());
        assert!(read(long).is_err());
        assert_eq!(asked(), 3);
        // bd 1.2 refuses the flag: interactions.jsonl, and bd isn't asked for events again while
        // that answer holds.
        answer_with("echo 'Error: unknown flag: --events' >&2; exit 1\n");
        assert_eq!(read(long).unwrap(), ["ana priority"]);
        assert_eq!(read(long).unwrap(), ["ana priority"]);
        assert_eq!(asked(), 4);
        // Once that answer is older than the wait, an upgraded bd is asked, and answers.
        answer_with("echo '[]'\n");
        assert!(read(Duration::ZERO).unwrap().is_empty());
        assert_eq!(asked(), 5);
        assert!(read(long).unwrap().is_empty());
        assert_eq!(asked(), 6, "an answer forgets the refusal");
    }

    #[test]
    fn a_bd_without_audit_events_is_told_apart_from_a_failed_read() {
        // bd 1.2.2's answer, as `bd_read` words it.
        assert!(refuses_events(&BridgeError::Failed(
            "bd history: Error: unknown flag: --events".into()
        )));
        assert!(!refuses_events(&BridgeError::Failed(
            "bd history: Error: database is locked".into()
        )));
        assert!(!refuses_events(&BridgeError::Timeout(
            "unknown flag".into()
        )));
    }

    #[test]
    fn the_tracker_dir_is_bd_wheres_path() {
        let out = "Note: a notice {not json}\n{\n  \"database_path\": \"/x/.beads/embeddeddolt\",\n  \"path\": \"/x/.beads\"\n}\n";
        assert_eq!(tracker_dir(out).unwrap(), "/x/.beads");
        assert!(tracker_dir("{\"path\": \"relative/.beads\"}").is_err());
        assert!(tracker_dir("no tracker here").is_err());
    }

    #[test]
    fn field_changes_ask_bd_where_once_until_it_is_stale() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        let line = |by: &str| {
            format!("{{\"kind\":\"field_change\",\"created_at\":\"2026-12-17T10:00:00Z\",\"actor\":\"{by}\",\"issue_id\":\"t-1\",\"extra\":{{\"field\":\"priority\",\"old_value\":\"2\",\"new_value\":\"1\"}}}}\n")
        };
        std::fs::write(old.join("interactions.jsonl"), line("ana")).unwrap();
        // A stand-in bd: each `bd where` is counted, and names the folder in `points`.
        let (calls, points) = (tmp.path().join("calls"), tmp.path().join("points"));
        std::fs::write(&points, old.to_str().unwrap()).unwrap();
        let bd = tmp.path().join("bd");
        std::fs::write(
            &bd,
            format!(
                "#!/bin/sh\necho x >> '{}'\nprintf '{{\"path\": \"%s\"}}\\n' \"$(cat '{}')\"\n",
                calls.display(),
                points.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
        let home = tempfile::tempdir().unwrap();
        let b = KitchenBridge::open(crate::store::Store::new(home.path().to_path_buf()));
        b.set_tool("bd", Some(bd.to_str().unwrap())).unwrap();
        let p = Project {
            id: "p".into(),
            name: "p".into(),
            folder: tmp.path().to_str().unwrap().into(),
            kitchen: crate::store::KitchenRef {
                host: crate::store::LOCAL.into(),
                name: String::new(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        let asked = || {
            std::fs::read_to_string(&calls)
                .unwrap_or_default()
                .lines()
                .count()
        };
        let by = |c: Vec<FieldChange>| c.into_iter().map(|c| c.by).collect::<Vec<_>>();
        let hour = Duration::from_secs(3600);
        let read = |ttl| by(field_changes_within(&b, &p, "t-1", ttl).unwrap());
        assert_eq!(read(hour), ["ana"]);
        assert_eq!(read(hour), ["ana"]);
        assert_eq!(asked(), 1, "the folder is asked for once");
        // The tracker moves. Until the folder is stale its old place reads as no changes, with
        // no second `bd where`; once stale, bd is asked again.
        std::fs::remove_file(old.join("interactions.jsonl")).unwrap();
        std::fs::write(new.join("interactions.jsonl"), line("ben")).unwrap();
        std::fs::write(&points, new.to_str().unwrap()).unwrap();
        assert!(read(hour).is_empty());
        assert_eq!(asked(), 1);
        assert_eq!(read(Duration::ZERO), ["ben"]);
        assert_eq!(asked(), 2);
        // A tracker with no file yet has no changes, isn't an error, and asks bd nothing more.
        std::fs::remove_file(new.join("interactions.jsonl")).unwrap();
        assert!(read(hour).is_empty());
        assert_eq!(asked(), 2);
    }

    #[test]
    fn a_github_sync_that_stops_partway_still_shows_what_it_moved() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("proj");
        let noms = folder.join(".beads/embeddeddolt/p/.dolt/noms");
        std::fs::create_dir_all(&noms).unwrap();
        std::fs::write(noms.join("manifest"), "root-1").unwrap();
        std::fs::write(
            folder.join(".beads/metadata.json"),
            r#"{"backend":"dolt","dolt_mode":"embedded"}"#,
        )
        .unwrap();
        // A stand-in bd: `github` pulls a task into the store, then fails; `list` answers it.
        let bd = tmp.path().join("bd");
        std::fs::write(
            &bd,
            "#!/bin/sh\nm=.beads/embeddeddolt/p/.dolt/noms/manifest\nif [ \"$1\" = github ]; then echo root-2 > $m; echo 'Error: rate limited' >&2; exit 1; fi\necho \"[{\\\"id\\\":\\\"$(cat $m)\\\"}]\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
        let home = tempfile::tempdir().unwrap();
        let mut b = KitchenBridge::open(crate::store::Store::new(home.path().to_path_buf()));
        b.bead_list_gap = Duration::from_secs(3600);
        b.set_tool("bd", Some(bd.to_str().unwrap())).unwrap();
        let kitchen = crate::store::KitchenRef {
            host: crate::store::LOCAL.into(),
            name: String::new(),
        };
        let project = b
            .store()
            .add_project("p", folder.to_str().unwrap(), kitchen)
            .unwrap();
        let shown = || recent(&b, &project, READ_TIMEOUT).unwrap()[0].id.clone();
        assert_eq!(shown(), "root-1");
        let wait = Duration::from_secs(60);
        assert!(sync_within(&b, &project.id, storage::Tasks::Beads, wait).is_err());
        assert_eq!(shown(), "root-2");
    }

    #[test]
    fn a_github_sync_says_what_moved_or_why_it_stopped() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        // A stand-in bd: `github` runs the script in `answer`; `list` gives two issues.
        let answer = tmp.path().join("answer");
        let bd = tmp.path().join("bd");
        std::fs::write(
            &bd,
            format!(
                "#!/bin/sh\nif [ \"$1\" = github ]; then . '{}'; fi\necho '[{{\"id\":\"t-1\"}},{{\"id\":\"t-2\"}}]'\n",
                answer.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
        let answer_with = |script: &str| std::fs::write(&answer, script).unwrap();
        let home = tempfile::tempdir().unwrap();
        let b = KitchenBridge::open(crate::store::Store::new(home.path().to_path_buf()));
        b.set_tool("bd", Some(bd.to_str().unwrap())).unwrap();
        let project = b
            .store()
            .add_project(
                "p",
                tmp.path().to_str().unwrap(),
                crate::store::KitchenRef {
                    host: crate::store::LOCAL.into(),
                    name: String::new(),
                },
            )
            .unwrap();
        let sync = |wait| sync_within(&b, &project.id, storage::Tasks::Beads, wait);
        let long = Duration::from_secs(60);

        answer_with(
            "echo '  Fetching issues from GitHub...'\necho '✓ Pulled 3 issues (2 created, 1 updated)'\necho '✓ Pushed 4 issues'\necho '→ Resolved 1 conflicts'\nexit 0\n",
        );
        assert_eq!(
            sync(long).unwrap(),
            SyncOutcome {
                issues: 2,
                github: Some(GithubSync {
                    pulled: 3,
                    created: 2,
                    updated: 1,
                    pushed: 4,
                    conflicts: 1,
                }),
                noted: None,
            }
        );

        // A summary that leaves out a part counts each part by its own word.
        answer_with("echo '✓ Pulled 3 issues (1 updated)'\nexit 0\n");
        assert_eq!(
            sync(long).unwrap().github,
            Some(GithubSync {
                pulled: 3,
                updated: 1,
                ..GithubSync::default()
            })
        );

        // No summary line it knows: no counts, never "nothing to move".
        answer_with("echo 'Sync finished'\nexit 0\n");
        assert_eq!(
            sync(long).unwrap(),
            SyncOutcome {
                issues: 2,
                github: None,
                noted: None,
            }
        );

        // Printing nothing gives no counts either.
        answer_with("exit 0\n");
        assert_eq!(sync(long).unwrap().github, None);

        // An error bd reports as JSON stops the sync even when bd exits 0, pretty-printed too.
        for json in [
            "echo '{\"error\":\"repository not configured\"}'",
            "printf '{\\n  \"error\": \"repository not configured\"\\n}\\n'",
        ] {
            answer_with(&format!("{json}\nexit 0\n"));
            let quiet = sync(long).unwrap_err().to_string();
            assert!(
                quiet.contains("GitHub sync stopped: repository not configured"),
                "{json}: {quiet}"
            );
        }

        // On exit 0 an `Error:` line about one issue keeps the counts of what moved, and is told.
        answer_with("echo 'Error: issue 7 has no title' >&2\necho '✓ Pushed 4 issues'\nexit 0\n");
        assert_eq!(
            sync(long).unwrap(),
            SyncOutcome {
                issues: 2,
                github: Some(GithubSync {
                    pushed: 4,
                    ..GithubSync::default()
                }),
                noted: Some("issue 7 has no title".into()),
            }
        );

        // A JSON record about one issue among other output doesn't stop a sync that finished, and
        // an empty or non-text error isn't shown as a reason.
        answer_with(
            "echo '{\"id\":\"t-9\",\"error\":\"skipped\"}'\necho '✓ Pushed 1 issue'\nexit 0\n",
        );
        assert_eq!(sync(long).unwrap().github.map(|g| g.pushed), Some(1));
        answer_with("echo '{\"id\":\"t-9\",\"error\":\"skipped\"}'\nexit 0\n");
        assert_eq!(sync(long).unwrap().github, None);
        for (body, exit) in [
            ("{\"error\":\"\"}", 0),
            ("{\"error\":{\"code\":7}}", 0),
            ("{\"error\":\"\"}", 1),
            ("{\"error\":{\"code\":7}}", 1),
        ] {
            answer_with(&format!("echo '{body}'\nexit {exit}\n"));
            let plain = sync(long).unwrap_err().to_string();
            assert!(
                plain.contains("GitHub sync stopped before it finished. Check bd github status."),
                "{body} exit {exit}: {plain}"
            );
        }

        // bd's own reason, from its `Error:` line, not a warning before it.
        answer_with(
            "echo 'Warning: rate limit low' >&2\necho 'Error: GitHub token not configured (set github.token)' >&2\nexit 1\n",
        );
        let stopped = sync(long).unwrap_err().to_string();
        assert!(
            stopped.contains("GitHub sync stopped: GitHub token not configured (set github.token)"),
            "{stopped}"
        );

        // A sync that runs past the wait is stopped, and says so.
        answer_with("exec sleep 5\n");
        let slow = sync(Duration::from_secs(1)).unwrap_err().to_string();
        assert!(
            slow.contains("GitHub sync didn't finish within 1 second, so Yoke stopped it."),
            "{slow}"
        );
    }

    #[test]
    fn a_wait_is_said_in_whole_minutes_or_in_seconds() {
        assert_eq!(spoken(Duration::from_secs(120)), "2 minutes");
        assert_eq!(spoken(Duration::from_secs(60)), "1 minute");
        assert_eq!(spoken(Duration::from_secs(1)), "1 second");
        assert_eq!(spoken(Duration::from_secs(90)), "90 seconds");
    }

    /// A project on a rig, moved to its server when `moved`, and the server it moved to.
    fn on_server(
        moved: bool,
    ) -> (
        crate::bridge::tests::Rig,
        Project,
        std::rc::Rc<project_tasks::tests::Fake>,
    ) {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("project");
        std::fs::create_dir_all(folder.join(".beads")).unwrap();
        if moved {
            std::fs::write(
                folder.join(".beads/config.yaml"),
                format!("{}\n", project_tasks::LOCK),
            )
            .unwrap();
        }
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let server = std::rc::Rc::new(project_tasks::tests::Fake::default());
        server.change(
            "p-1",
            serde_json::json!({ "title": "Old", "status": "blocked", "priority": 2, "assignee": "eng",
                "labels": ["needs-you", "ui"], "metadata": { "team": "x" } }),
        );
        (rig, p, server)
    }

    fn the(
        server: &std::rc::Rc<project_tasks::tests::Fake>,
    ) -> impl Fn(&str) -> std::result::Result<Box<dyn project_tasks::Server>, String> + '_ {
        |_| Ok(Box::new(server.clone()) as Box<dyn project_tasks::Server>)
    }

    fn nothing(_: &Project) {}

    /// Reaches a moved project through `servers`, leaving its bd copy as it is.
    fn reach<'a>(servers: &'a Servers<'a>) -> Moved<'a> {
        Moved {
            servers,
            catch_up: &nothing,
        }
    }

    #[test]
    fn a_moved_projects_board_writes_reach_its_server_and_not_bd() {
        let (rig, p, server) = on_server(true);
        let w = |w: Write| write_with(&rig.bridge, &p, "p-1", &w, "Pat", &reach(&the(&server)));
        w(Write::Title {
            title: " New name ".into(),
        })
        .unwrap();
        w(Write::Comment {
            text: " Looks good ".into(),
        })
        .unwrap();
        w(Write::Label { label: "ux".into() }).unwrap();
        w(Write::Rank { rank: Some(3) }).unwrap();
        w(Write::Assignee {
            assignee: " ".into(),
        })
        .unwrap();
        set_priority_with(&rig.bridge, &p, "p-1", 0, &reach(&the(&server))).unwrap();
        let task = server.task("p-1");
        assert_eq!(task["title"], "New name");
        assert_eq!(task["labels"], serde_json::json!(["needs-you", "ui", "ux"]));
        assert_eq!(
            task["metadata"],
            serde_json::json!({ "team": "x", "rank": 3 })
        );
        assert_eq!(task["assignee"], serde_json::Value::Null);
        assert_eq!(task["priority"], 0);
        assert_eq!(server.comments("p-1"), ["Looks good"]);

        // Closing settles what the task asked of a person; taking its rank off keeps its other
        // metadata.
        w(Write::Status {
            status: "closed".into(),
        })
        .unwrap();
        w(Write::Rank { rank: None }).unwrap();
        let task = server.task("p-1");
        assert_eq!(task["status"], "closed");
        assert_eq!(task["labels"], serde_json::json!(["ui", "ux"]));
        assert_eq!(task["metadata"], serde_json::json!({ "team": "x" }));
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn a_labelled_task_in_a_moved_project_is_made_on_its_server_with_its_labels() {
        let (rig, p, server) = on_server(true);
        let servers = the(&server);
        let add = || {
            let moved = reach(&servers);
            add_labelled_with(
                &rig.bridge,
                &p,
                "Pocket",
                "Words",
                &["yoke:idea", "discussion"],
                "Pat",
                &moved,
            )
        };
        let id = add().unwrap();
        let made = server.task(&id);
        assert_eq!(made["title"], "Pocket");
        assert_eq!(made["description"], "Words");
        assert_eq!(
            made["labels"],
            serde_json::json!(["yoke:idea", "discussion"])
        );
        server.refuse("viewer");
        assert!(matches!(add(), Err(BridgeError::Refused(_))));
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn an_add_that_may_have_happened_is_unconfirmed() {
        let (rig, p, _) = on_server(false);
        let add = || add_labelled(&rig.bridge, &p, "Pocket", "", &["yoke:idea"], "Pat");
        rig.kitchen_cases("  create) echo 'note: syncing'; echo p-9 ;;");
        assert_eq!(add().unwrap(), "p-9");
        rig.kitchen_cases("  create) echo 'all done here' ;;");
        assert!(matches!(add(), Err(BridgeError::Unconfirmed(_))));
        rig.kitchen_cases("  create) echo no >&2; exit 1 ;;");
        assert!(matches!(add(), Err(BridgeError::Failed(_))));
    }

    #[test]
    fn a_new_task_or_epic_goes_to_bd_and_answers_with_its_id() {
        let (rig, p, _) = on_server(false);
        rig.kitchen_cases("  create) echo 'note: syncing'; echo p-9 ;;");
        let add = |kind, title: &str| create(&rig.bridge, &p, kind, title, "Pat");
        assert_eq!(add(NewKind::Epic, " -x plan ").unwrap(), "p-9");
        assert_eq!(add(NewKind::Task, "Water").unwrap(), "p-9");
        assert_eq!(
            rig.calls(),
            [
                "create|--title=-x plan|--type|epic|--silent|--actor|Pat",
                "create|--title=Water|--type|task|--silent|--actor|Pat",
            ]
            .map(|line| line.split('|').map(str::to_string).collect::<Vec<_>>())
        );
    }

    #[test]
    fn a_new_task_needs_a_one_line_title_and_an_answer_with_no_id_is_unconfirmed() {
        let (rig, p, _) = on_server(false);
        let add = |title: &str| create(&rig.bridge, &p, NewKind::Task, title, "Pat");
        for title in ["  ", "a\nb"] {
            assert!(matches!(add(title), Err(BridgeError::Invalid(_))));
        }
        assert!(rig.calls().is_empty());
        rig.kitchen_cases("  create) echo 'all done here' ;;");
        let said = add("Water").unwrap_err();
        assert!(matches!(said, BridgeError::Unconfirmed(_)), "{said}");
        // A swarm's Mac out of reach part way may have added it too; a refusal by bd didn't.
        let down = Project {
            kitchen: crate::store::KitchenRef {
                host: "down".into(),
                ..p.kitchen.clone()
            },
            ..p.clone()
        };
        let lost = create(&rig.bridge, &down, NewKind::Task, "Water", "Pat").unwrap_err();
        assert!(matches!(lost, BridgeError::Unconfirmed(_)), "{lost}");
        let timed_out = maybe_added(BridgeError::Timeout("bd".into()));
        assert!(matches!(timed_out, BridgeError::Unconfirmed(_)));
        rig.kitchen_cases("  create) echo no >&2; exit 1 ;;");
        let refused = add("Water").unwrap_err();
        assert!(!matches!(refused, BridgeError::Unconfirmed(_)), "{refused}");
    }

    #[test]
    fn a_new_epic_in_a_moved_project_is_made_on_its_server_and_not_in_bd() {
        let (rig, p, server) = on_server(true);
        let caught_up = std::cell::Cell::new(0);
        let catch_up = |_: &Project| caught_up.set(caught_up.get() + 1);
        let servers = the(&server);
        let moved = Moved {
            servers: &servers,
            catch_up: &catch_up,
        };
        let id = create_with(&rig.bridge, &p, NewKind::Epic, "Plan", "Pat", &moved).unwrap();
        assert_eq!(server.task(&id)["title"], "Plan");
        assert_eq!(server.task(&id)["issue_type"], "epic");
        assert_eq!(caught_up.get(), 1);
        server.refuse("viewer");
        let refused = create_with(&rig.bridge, &p, NewKind::Epic, "Two", "Pat", &moved);
        assert!(matches!(refused, Err(BridgeError::Refused(_))));
        struct Lost(String);
        impl project_tasks::Server for Lost {
            fn ask(
                &self,
                _: &str,
                _: &str,
                _: Option<serde_json::Value>,
            ) -> std::result::Result<serde_json::Value, project_tasks::Refusal> {
                Err(project_tasks::Refusal {
                    code: None,
                    why: self.0.clone(),
                })
            }
        }
        // No answer may mean it was added; signed out means it wasn't.
        let ask = |why: &str| project_tasks::board::create(&Lost(why.into()), NewKind::Task, "Two");
        assert!(matches!(
            ask("Yoke can't reach the project server: timeout."),
            Err(BridgeError::Unconfirmed(_))
        ));
        assert!(matches!(
            ask(project_tasks::SIGN_IN_AGAIN),
            Err(BridgeError::Refused(_))
        ));
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn a_project_that_has_not_moved_still_writes_bd() {
        let (rig, p, server) = on_server(false);
        let nowhere = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            panic!("a project still in bd has no server to ask")
        };
        write_with(
            &rig.bridge,
            &p,
            "p-1",
            &Write::Title {
                title: "New".into(),
            },
            "Pat",
            &reach(&nowhere),
        )
        .unwrap();
        set_priority_with(&rig.bridge, &p, "p-1", 1, &reach(&nowhere)).unwrap();
        assert_eq!(
            rig.calls(),
            [
                vec!["update", "p-1", "--title=New", "--actor", "Pat"],
                vec!["update", "p-1", "--priority", "1"],
            ]
        );
        assert_eq!(server.task("p-1")["title"], "Old");
    }

    #[test]
    fn a_write_the_server_refuses_says_why_and_reaches_nothing() {
        let (rig, p, server) = on_server(true);
        server.refuse("viewer");
        let refused = write_with(
            &rig.bridge,
            &p,
            "p-1",
            &Write::Title {
                title: "New".into(),
            },
            "Pat",
            &reach(&the(&server)),
        );
        assert!(
            matches!(&refused, Err(BridgeError::Refused(why)) if why == "Viewers can't change this project's tasks."),
            "{refused:?}"
        );
        // A project whose server this Mac can't reach is refused too, and bd isn't tried.
        let unkept = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            Err("This Mac doesn't keep the project's room, so Yoke can't reach its server.".into())
        };
        let refused = set_priority_with(&rig.bridge, &p, "p-1", 0, &reach(&unkept));
        assert!(
            matches!(&refused, Err(BridgeError::Refused(why)) if why == "This Mac doesn't keep the project's room, so Yoke can't reach its server."),
            "{refused:?}"
        );
        assert_eq!(server.task("p-1")["title"], "Old");
        assert!(rig.calls().is_empty());
    }

    #[test]
    fn a_label_added_on_the_server_meanwhile_is_kept() {
        let (rig, p, server) = on_server(true);
        let label = |l: &str| {
            write_with(
                &rig.bridge,
                &p,
                "p-1",
                &Write::Label { label: l.into() },
                "Pat",
                &reach(&the(&server)),
            )
        };
        server.race(1);
        label("ux").unwrap();
        assert_eq!(
            server.task("p-1")["labels"],
            serde_json::json!(["needs-you", "ui", "other-2", "ux"])
        );
        server.race(3);
        let refused = label("perf");
        assert!(
            matches!(&refused, Err(BridgeError::Refused(why)) if why == "Someone else kept changing this task at the same time. Try again in a moment."),
            "{refused:?}"
        );
    }

    #[test]
    fn a_moved_projects_captured_excerpt_names_its_agent_writer_but_host_edits_do_not() {
        use crate::project_tasks::Server;
        use serde_json::Value;
        use std::{cell::RefCell, rc::Rc};
        struct Recorded {
            inner: Rc<project_tasks::tests::Fake>,
            writes: Rc<RefCell<Vec<Value>>>,
        }
        impl Server for Recorded {
            fn ask(
                &self,
                method: &str,
                path: &str,
                body: Option<Value>,
            ) -> std::result::Result<Value, project_tasks::Refusal> {
                if method == "POST" && path == "/memories" {
                    self.writes.borrow_mut().push(body.clone().unwrap());
                }
                self.inner.ask(method, path, body)
            }
        }
        let (rig, p, server) = on_server(true);
        let writes = Rc::new(RefCell::new(Vec::new()));
        let servers = |_: &str| {
            Ok(Box::new(Recorded {
                inner: server.clone(),
                writes: writes.clone(),
            }) as Box<dyn Server>)
        };
        let moved = reach(&servers);
        let source = Said {
            by: "Invited person Pat".into(),
            at: 60_000,
            message: Some("01PLAN".into()),
        };
        remember_excerpt_with(
            &rig.bridge,
            &p,
            "moment-plan",
            "A pilot first",
            &source,
            "atlas",
            &moved,
        )
        .unwrap();
        assert_eq!(writes.borrow()[0]["agent"], "atlas");
        assert!(server.memories()["moment-plan"].contains("yoke message 01PLAN"));
        remember_excerpt_with(
            &rig.bridge,
            &p,
            "moment-plan",
            "Changed words",
            &source,
            "atlas",
            &moved,
        )
        .unwrap();
        assert_eq!(writes.borrow().len(), 1, "an existing memory is preserved");
        remember_with(
            &rig.bridge,
            &p,
            "host-note",
            "Pat's own note",
            None,
            "Pat",
            60_000,
            &moved,
        )
        .unwrap();
        assert!(
            writes.borrow()[1].get("agent").is_none(),
            "the host still writes as themselves"
        );
        server.refuse("viewer");
        let refused = remember_excerpt_with(
            &rig.bridge,
            &p,
            "moment-refused",
            "A pilot",
            &source,
            "atlas",
            &moved,
        );
        assert!(matches!(refused, Err(BridgeError::Invalid(_))));
        assert!(rig.calls().is_empty());
    }

    #[test]
    fn a_capture_taken_without_an_answer_does_not_restore_a_later_server_deletion() {
        use crate::project_tasks::{Refusal, Server};
        use serde_json::{json, Value};
        use std::{cell::RefCell, collections::HashSet, rc::Rc};
        struct Lost {
            inner: Rc<project_tasks::tests::Fake>,
            ids: Rc<RefCell<Vec<String>>>,
            taken: Rc<RefCell<HashSet<String>>>,
        }
        impl Server for Lost {
            fn ask(
                &self,
                method: &str,
                path: &str,
                body: Option<Value>,
            ) -> std::result::Result<Value, Refusal> {
                if method == "POST" && path == "/memories" {
                    let id = body.as_ref().unwrap()["id"].as_str().unwrap().to_string();
                    self.ids.borrow_mut().push(id.clone());
                    if !self.taken.borrow_mut().insert(id) {
                        return Ok(json!({}));
                    }
                    self.inner.ask(method, path, body)?;
                    return Err(Refusal {
                        code: None,
                        why: "The answer was lost.".into(),
                    });
                }
                self.inner.ask(method, path, body)
            }
        }
        let (rig, p, server) = on_server(true);
        let ids = Rc::new(RefCell::new(Vec::new()));
        let taken = Rc::new(RefCell::new(HashSet::new()));
        let servers = |_: &str| {
            Ok(Box::new(Lost {
                inner: server.clone(),
                ids: ids.clone(),
                taken: taken.clone(),
            }) as Box<dyn Server>)
        };
        let moved = reach(&servers);
        let source = Said {
            by: "Pat".into(),
            at: 60_000,
            message: Some("01PLAN".into()),
        };
        let first = remember_excerpt_with(
            &rig.bridge,
            &p,
            "moment-plan",
            "A pilot first",
            &source,
            "atlas",
            &moved,
        );
        assert!(matches!(first, Err(BridgeError::Failed(_))));
        assert!(server.memories().contains_key("moment-plan"));
        server.remember("moment-plan", None);
        remember_excerpt_with(
            &rig.bridge,
            &p,
            "moment-plan",
            "A pilot first",
            &source,
            "atlas",
            &moved,
        )
        .unwrap();
        assert!(
            server.memories().is_empty(),
            "a retry must not resurrect the forgotten memory"
        );
        let ids = ids.borrow();
        assert_eq!(ids.len(), 2);
        assert_eq!(ids[0], ids[1]);
        assert!(ids[0].len() <= 64);
    }

    #[test]
    fn a_moved_projects_memories_are_saved_forgotten_and_restored_on_its_server() {
        let (rig, p, server) = on_server(true);
        let servers = the(&server);
        let on = memory_server(&rig.bridge, &p, &servers).unwrap();
        let on = on.as_deref();
        assert!(
            on.is_some(),
            "a moved project keeps its memories on its server"
        );
        remember_on(
            &rig.bridge,
            &p,
            on,
            "deploy-day",
            "Fridays",
            Some(1),
            "Pat",
            1_797_124_800_000,
        )
        .unwrap();
        assert_eq!(
            server.memories()["deploy-day"],
            "[P1] Fridays (said by Pat, 2026-12-13 01:20 UTC)"
        );
        let was = forget_on(&rig.bridge, &p, on, "deploy-day", "Pat").unwrap();
        assert!(server.memories().is_empty());
        // bd's copy hasn't caught up, so whether the key was saved again is read from the server.
        server.remember("other", Some("x"));
        restore_on(&rig.bridge, &p, on, &was, "Sam").unwrap();
        assert_eq!(
            server.memories()["deploy-day"],
            "[P1] Fridays (said by Pat, 2026-12-13 01:20 UTC)"
        );
        let again = restore_on(&rig.bridge, &p, on, &was, "Sam");
        assert!(matches!(again, Err(BridgeError::Invalid(_))), "{again:?}");
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
        let refused = forget_on(&rig.bridge, &p, on, "nothing", "Pat");
        assert!(
            matches!(refused, Err(BridgeError::Invalid(_))),
            "{refused:?}"
        );

        let (rig, p, _) = on_server(false);
        assert!(memory_server(&rig.bridge, &p, &servers).unwrap().is_none());
    }

    #[test]
    fn a_moved_projects_bd_copy_catches_up_right_after_each_change_the_server_took() {
        let (rig, p, server) = on_server(true);
        let caught = std::cell::Cell::new(0);
        let count = |_: &Project| caught.set(caught.get() + 1);
        let servers = the(&server);
        let moved = Moved {
            servers: &servers,
            catch_up: &count,
        };
        let title = Write::Title {
            title: "New".into(),
        };
        write_with(&rig.bridge, &p, "p-1", &title, "Pat", &moved).unwrap();
        assert_eq!(caught.get(), 1);
        set_priority_with(&rig.bridge, &p, "p-1", 0, &moved).unwrap();
        assert_eq!(caught.get(), 2);
        hold_with(&rig.bridge, &p, &["p-1".into()], true, "Pat", &moved).unwrap();
        assert_eq!(caught.get(), 3);
        remember_with(&rig.bridge, &p, "k", "Fridays", None, "Pat", 0, &moved).unwrap();
        assert_eq!(caught.get(), 4);
        let was = forget_with(&rig.bridge, &p, "k", "Pat", &moved).unwrap();
        assert_eq!(caught.get(), 5);
        restore_with(&rig.bridge, &p, &was, "Pat", &moved).unwrap();
        assert_eq!(caught.get(), 6);
        // A change the server didn't take changed nothing to catch up with.
        server.refuse("viewer");
        assert!(write_with(&rig.bridge, &p, "p-1", &title, "Pat", &moved).is_err());
        assert!(set_priority_with(&rig.bridge, &p, "p-1", 1, &moved).is_err());
        assert!(remember_with(&rig.bridge, &p, "k", "x", None, "Pat", 0, &moved).is_err());
        assert_eq!(caught.get(), 6);
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn a_change_the_server_may_have_made_is_unconfirmed_and_the_copy_still_catches_up() {
        let (rig, p, server) = on_server(true);
        let caught = std::cell::Cell::new(0);
        let count = |_: &Project| caught.set(caught.get() + 1);
        let servers = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            Ok(Box::new(project_tasks::tests::Unread(server.clone())))
        };
        let moved = Moved {
            servers: &servers,
            catch_up: &count,
        };
        let unsure =
            |r: Result<()>| assert!(matches!(r, Err(BridgeError::Unconfirmed(_))), "{r:?}");
        let title = Write::Title {
            title: "New".into(),
        };
        unsure(write_with(&rig.bridge, &p, "p-1", &title, "Pat", &moved));
        assert_eq!(server.task("p-1")["title"], "New");
        assert_eq!(caught.get(), 1);
        unsure(set_priority_with(&rig.bridge, &p, "p-1", 0, &moved));
        assert_eq!(server.task("p-1")["priority"], 0);
        assert_eq!(caught.get(), 2);
        // Worked out from what the task holds: the read before it was answered, the change wasn't.
        let label = Write::Label { label: "ux".into() };
        unsure(write_with(&rig.bridge, &p, "p-1", &label, "Pat", &moved));
        assert_eq!(caught.get(), 3);
        let held = ["p-1".to_string()];
        unsure(hold_with(&rig.bridge, &p, &held, true, "Pat", &moved));
        assert_eq!(caught.get(), 4);
        let added = create_with(&rig.bridge, &p, NewKind::Task, "Water", "Pat", &moved);
        unsure(added.map(|_| ()));
        assert_eq!(caught.get(), 5);
        unsure(remember_with(
            &rig.bridge,
            &p,
            "k",
            "Fridays",
            None,
            "Pat",
            1_797_124_800_000,
            &moved,
        ));
        let kept = "Fridays (said by Pat, 2026-12-13 01:20 UTC)";
        assert_eq!(server.memories()["k"], kept);
        assert_eq!(caught.get(), 6);
        let was = find(&saved(&rig.bridge, &p, Some(&*server)).unwrap(), "k").unwrap();
        unsure(forget_with(&rig.bridge, &p, "k", "Pat", &moved).map(drop));
        assert!(server.memories().is_empty());
        assert_eq!(caught.get(), 7);
        unsure(restore_with(&rig.bridge, &p, &was, "Pat", &moved));
        assert_eq!(server.memories()["k"], kept);
        assert_eq!(caught.get(), 8);
    }

    #[test]
    fn a_change_that_got_no_answer_is_unconfirmed_without_a_second_wait_and_an_unsent_one_refused()
    {
        let (rig, p, server) = on_server(true);
        let caught = std::cell::Cell::new(0);
        let count = |_: &Project| caught.set(caught.get() + 1);
        let silent = |reads| {
            let server = server.clone();
            move |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
                let server = server.clone();
                Ok(Box::new(project_tasks::tests::Silent {
                    server,
                    reads,
                    answers: Default::default(),
                }))
            }
        };
        let title = Write::Title {
            title: "New".into(),
        };
        let label = Write::Label { label: "ux".into() };
        let writes = silent(false);
        let moved = Moved {
            servers: &writes,
            catch_up: &count,
        };
        for w in [&title, &label] {
            let said = write_with(&rig.bridge, &p, "p-1", w, "Pat", &moved);
            assert!(matches!(said, Err(BridgeError::Unconfirmed(_))), "{said:?}");
        }
        let said = set_priority_with(&rig.bridge, &p, "p-1", 0, &moved);
        assert!(matches!(said, Err(BridgeError::Unconfirmed(_))), "{said:?}");
        let said = create_with(&rig.bridge, &p, NewKind::Task, "Water", "Pat", &moved);
        assert!(matches!(said, Err(BridgeError::Unconfirmed(_))), "{said:?}");
        assert_eq!(caught.get(), 0);
        // A label is worked out from the task: when that can't be read, no change is sent.
        let reads = silent(true);
        let moved = Moved {
            servers: &reads,
            catch_up: &count,
        };
        let said = write_with(&rig.bridge, &p, "p-1", &label, "Pat", &moved);
        assert!(matches!(said, Err(BridgeError::Refused(_))), "{said:?}");
        let ids = ["p-1".to_string(), "p-2".to_string()];
        assert!(hold_with(&rig.bridge, &p, &ids, true, "Pat", &moved).is_err());
        assert_eq!(caught.get(), 0);
        // The first task needs no change, so only the second's gets no answer.
        server.change("p-1", serde_json::json!({ "labels": ["one-reading"] }));
        server.change("p-2", serde_json::json!({ "title": "Two" }));
        let moved = Moved {
            servers: &writes,
            catch_up: &count,
        };
        assert!(hold_with(&rig.bridge, &p, &ids, true, "Pat", &moved).is_err());
        assert_eq!(caught.get(), 1);
    }

    #[test]
    fn a_reading_answers_hold_and_its_undo_reach_a_moved_projects_server() {
        let (rig, p, server) = on_server(true);
        let held = ["p-1".to_string()];
        hold_with(&rig.bridge, &p, &held, true, "Pat", &reach(&the(&server))).unwrap();
        assert_eq!(
            server.task("p-1")["labels"],
            serde_json::json!(["needs-you", "ui", "one-reading"])
        );
        // Someone adds a label between the read and the change: it stays.
        server.race(1);
        hold_with(&rig.bridge, &p, &held, false, "Pat", &reach(&the(&server))).unwrap();
        assert_eq!(
            server.task("p-1")["labels"],
            serde_json::json!(["needs-you", "ui", "other-3"])
        );
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn a_retired_agents_tasks_go_to_its_replacement_on_a_moved_projects_server() {
        let (rig, p, server) = on_server(true);
        server.change(
            "p-2",
            serde_json::json!({ "status": "open", "assignee": "eng" }),
        );
        server.change("p-1", serde_json::json!({ "assignee": "eng" }));
        // The copy still says p-4 is eng's; on the server qa took it since. p-5 isn't there at all,
        // and p-6 became an epic.
        server.change(
            "p-6",
            serde_json::json!({ "status": "open", "assignee": "eng", "issue_type": "epic" }),
        );
        server.change(
            "p-4",
            serde_json::json!({ "status": "open", "assignee": "qa" }),
        );
        std::fs::write(
            rig.dir.path().join("list.json"),
            r#"[
                {"id":"p-1","issue_type":"task","status":"blocked","assignee":"eng"},
                {"id":"p-2","issue_type":"task","status":"open","assignee":"eng"},
                {"id":"p-3","issue_type":"task","status":"closed","assignee":"eng"},
                {"id":"p-4","issue_type":"task","status":"open","assignee":"eng"},
                {"id":"p-5","issue_type":"task","status":"open","assignee":"eng"},
                {"id":"p-6","issue_type":"task","status":"open","assignee":"eng"}
            ]"#,
        )
        .unwrap();
        let caught = std::cell::Cell::new(0);
        let count = |_: &Project| caught.set(caught.get() + 1);
        let servers = the(&server);
        let moved = Moved {
            servers: &servers,
            catch_up: &count,
        };
        let given =
            transfer_tasks_with(&rig.bridge, &p, "eng", "eng-moved", || Ok(()), &moved).unwrap();
        assert_eq!(given, ["task-1 (bd id p-1)", "task-2 (bd id p-2)"]);
        assert_eq!(server.task("p-1")["assignee"], "eng-moved");
        assert_eq!(server.task("p-2")["assignee"], "eng-moved");
        assert_eq!(server.task("p-4")["assignee"], "qa");
        assert_eq!(server.task("p-6")["assignee"], "eng");
        // Once before the copy lists the tasks, once after they moved.
        assert_eq!(caught.get(), 2);
        assert_eq!(
            rig.calls(),
            [vec!["list", "--assignee=eng", "--limit", "0", "--json"]]
        );
        let silent = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            Ok(Box::new(project_tasks::tests::Silent {
                server: server.clone(),
                reads: true,
                answers: Default::default(),
            }))
        };
        let moved = Moved {
            servers: &silent,
            catch_up: &count,
        };
        let lost = transfer_tasks_with(&rig.bridge, &p, "eng", "eng-moved", || Ok(()), &moved);
        assert!(lost.is_err());
        // Only the one before the list: none was given, and the server gave no answer.
        assert_eq!(caught.get(), 3);
        // The first goes over and the second gets no answer: the copy shows the first.
        for id in ["p-1", "p-2"] {
            server.change(id, serde_json::json!({ "assignee": "eng" }));
        }
        let one = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            Ok(Box::new(project_tasks::tests::Silent {
                server: server.clone(),
                reads: false,
                answers: std::cell::Cell::new(1),
            }))
        };
        let moved = Moved {
            servers: &one,
            catch_up: &count,
        };
        let lost = transfer_tasks_with(&rig.bridge, &p, "eng", "eng-moved", || Ok(()), &moved);
        assert!(matches!(lost, Err(BridgeError::Unconfirmed(_))), "{lost:?}");
        assert_eq!(server.task("p-1")["assignee"], "eng-moved");
        assert_eq!(caught.get(), 5);
    }

    #[test]
    fn while_everything_is_stopped_a_moved_project_takes_no_change() {
        let (rig, p, server) = on_server(true);
        std::fs::write(rig.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
        let asked = std::cell::Cell::new(0);
        let servers = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            asked.set(asked.get() + 1);
            Ok(Box::new(server.clone()) as Box<dyn project_tasks::Server>)
        };
        let refused = |r: Result<()>| {
            assert!(
                matches!(&r, Err(BridgeError::Refused(why)) if why == "Everything is stopped, so Yoke doesn't reach this project's server. Resume, then try again."),
                "{r:?}"
            )
        };
        let title = Write::Title {
            title: "New".into(),
        };
        refused(write_with(
            &rig.bridge,
            &p,
            "p-1",
            &title,
            "Pat",
            &reach(&servers),
        ));
        refused(set_priority_with(
            &rig.bridge,
            &p,
            "p-1",
            0,
            &reach(&servers),
        ));
        refused(hold_with(
            &rig.bridge,
            &p,
            &["p-1".into()],
            true,
            "Pat",
            &reach(&servers),
        ));
        assert_eq!(asked.get(), 0);
        assert_eq!(server.task("p-1")["title"], "Old");
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }

    #[test]
    fn no_code_the_project_server_refuses_with_reaches_the_person_as_it_is() {
        let (rig, p, server) = on_server(true);
        let title = Write::Title {
            title: "New".into(),
        };
        for (code, said) in [
            (
                "id_used",
                "The project server didn't take that change. Try again in a moment.",
            ),
            (
                "not_found",
                "The project server doesn't take that change. Update Yoke, then try again.",
            ),
            (
                "no_change",
                "There was nothing for the project server to change.",
            ),
            (
                "not_member",
                "You're no longer in this project on its server.",
            ),
            (
                "something_new",
                "The project server didn't take that change. Try again in a moment.",
            ),
        ] {
            server.refuse(code);
            let r = write_with(&rig.bridge, &p, "p-1", &title, "Pat", &reach(&the(&server)));
            assert!(
                matches!(&r, Err(BridgeError::Refused(why)) if why == said),
                "{code}: {r:?}"
            );
            let servers = the(&server);
            let on = memory_server(&rig.bridge, &p, &servers).unwrap();
            let r = remember_on(&rig.bridge, &p, on.as_deref(), "k", "t", None, "Pat", 0);
            assert!(
                matches!(&r, Err(BridgeError::Refused(why)) if why == said),
                "memory, {code}: {r:?}"
            );
        }
    }
}
