//! Moves a project's tasks and memories from bd on its creator's Mac to the project server, once, and from then on
//! keeps bd there as a read-only copy of the server's log. bd refuses direct writes; what gets into it
//! some other way is put back to what the server says, and named. No released build moves a project
//! yet (`OFFERED` in `server_move`); for one that has moved, the app keeps bd's copy current (`bd_mirror`) and sends the Board's
//! writes ([`board`]) and agents' memories ([`remember`]) to the server.

use crate::exec::{self, Spec};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub mod board;

const BD_TIMEOUT: Duration = Duration::from_secs(180);
const SERVER_TIMEOUT: Duration = Duration::from_secs(60);
/// What the server takes in one batch is 200 tasks and 2 MB.
const BATCH_TASKS: usize = 200;
const BATCH_BYTES: usize = 1_500_000;
/// The most UTF-16 units the server keeps of one comment.
const COMMENT_MAX: usize = 1024 * 1024;
/// What stands in for a picture in a comment too long to send.
const PICTURE_NOTE: &str = "[picture: kept in bd on the Mac this project came from]";
/// The start of the line that makes bd refuse writes, which ends by naming the room it was shut for:
/// projects can share one bd (git worktrees do), and only the one that shut it may open it.
const LOCK: &str =
    "readonly: true # Yoke: the project server holds these tasks, and bd is a copy of it";

/// Why a bd shut for another project isn't used.
pub const TAKEN: &str = "Another project that uses the same bd is on its project server, or a move of it there isn't settled, so bd is read-only for that one. If no other project uses it, take the readonly line out of config.yaml in bd's folder (.beads), then try again.";

type Row = Map<String, Value>;

/// A task's fields as bd exports them and the server keeps them.
const FIELDS: &[&str] = &[
    "title",
    "description",
    "status",
    "issue_type",
    "priority",
    "assignee",
    "labels",
    "design",
    "notes",
    "acceptance_criteria",
    "external_ref",
    "due_at",
    "defer_until",
    "close_reason",
    "metadata",
    "created_at",
    "created_by",
    "updated_at",
    "started_at",
    "closed_at",
];
/// What bd exports that isn't kept: `owner` is an email address, `ephemeral` and `wisp_type` say when
/// bd may delete a task, which the server never does, and the rest bd works out.
const LEFT_OUT: &[&str] = &[
    "_type",
    "id",
    "owner",
    "ephemeral",
    "wisp_type",
    "dependencies",
    "comments",
    "dependency_count",
    "dependent_count",
    "comment_count",
];
/// bd's own records, which its plain export leaves out: made with `--ephemeral`, they aren't tasks.
const BDS_OWN: &[&str] = &["agent", "role", "message"];
/// Set when a task is made. bd never changes them, so a copy isn't compared by them.
const MADE: &[&str] = &["created_at", "created_by"];

/// The project server's API for one project.
pub trait Server {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal>;
    /// `ask`, sent once and never again when no answer comes.
    fn ask_once(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.ask(method, path, body)
    }

    /// The id of the person it is asked as, when that is known.
    fn person(&self) -> Option<String> {
        None
    }
}

/// The code of a refusal made on this Mac, before anything was sent.
pub const NEVER_SENT: &str = "not_sent";

/// Why the server didn't do something: its own code for it (`http_NNN` when it answered with a
/// status but named none), or none when it couldn't be asked or its answer couldn't be read.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub code: Option<String>,
    pub why: String,
}

impl Refusal {
    /// Whether the server answered a write with something Yoke couldn't read, so it has settled
    /// the write one way or the other and nobody here knows which.
    pub(crate) fn unread(&self) -> bool {
        self.code.is_none() && self.why == UNREAD_WRITE
    }

    /// What to say when the server holds nothing of the project any more: its room was deleted, or
    /// the account that made it was.
    pub(crate) fn gone(&self) -> Option<&'static str> {
        match self.code.as_deref()? {
            "no_room" => Some(ROOM_GONE),
            "project_erased" => Some(ERASED),
            _ => None,
        }
    }

    /// Whether the server may have made the write it was sent all the same: no answer came, or none
    /// that says. Only for a write: a read that got no answer changed nothing.
    pub(crate) fn maybe_done(&self) -> bool {
        self.unread()
            || self.code.is_none() && [NO_ANSWER, UNSURE].iter().any(|s| self.why.starts_with(s))
    }
}

/// Whether `why` says the server gave no answer at all, after every try.
pub(crate) fn no_answer(why: &str) -> bool {
    [NO_ANSWER, NOT_SENT].iter().any(|s| why.starts_with(s))
}

impl From<Refusal> for String {
    fn from(r: Refusal) -> String {
        r.why
    }
}

/// Said when the person signed in isn't the one whose project it is.
pub(crate) const NOT_THEIRS: &str = "Only the person who shared this project can do that on its server. Sign in to Yoke as them, then try again.";

/// What the person is told when the server refused with `code`, naming the `task` it did, if any.
/// The code itself goes to Yoke's log.
fn refused(code: &str, task: Option<&str>) -> String {
    match (code, code.strip_prefix("bad_"), task) {
        ("not_member" | "host_only" | "owner_only", ..) => NOT_THEIRS.into(),
        ("http_413", ..) => "What Yoke sent is too big for the project server.".into(),
        // A field the server doesn't know: which one isn't said, so nobody can change it.
        (_, Some(field), Some(task)) if field != "field" => format!(
            "The project server can't take the {} of {task}. Change it in bd, then try again.",
            field.replace('_', " ")
        ),
        (_, Some(field), None) if field != "field" => {
            format!(
                "The project server can't take the {} it was sent.",
                field.replace('_', " ")
            )
        }
        (_, _, Some(task)) => {
            format!("The project server didn't take {task}. Yoke's log says why.")
        }
        _ => "The project server refused what Yoke asked. Yoke's log says why.".into(),
    }
}

/// Said when the server doesn't take the sign-in Yoke sent.
pub(crate) const SIGN_IN_AGAIN: &str =
    "The project server didn't accept your sign-in. Sign out, log in again, then try again.";

/// How a refusal starts when no answer came: the server may still have done what was asked.
const NO_ANSWER: &str = "Yoke can't reach the project server";

/// How a write's refusal starts when no try got as far as sending it.
const NOT_SENT: &str = "Yoke couldn't connect to the project server";

/// How a refusal starts when an answer came that doesn't say whether an earlier send was taken.
const UNSURE: &str = "The project server may have done that already";

/// One project on the relay at `relay`, asked with the signed-in person's token.
pub struct Project {
    url: String,
    /// The server `url` is on: the one the token is asked for.
    relay: String,
    token: crate::relay::Token,
}

/// Said when the server answered a write and its answer couldn't be read.
pub(crate) const UNREAD_WRITE: &str =
    "Yoke couldn't read the project server's answer, so it can't tell whether that change was made.";

/// What the person is told when the server answered and its answer couldn't be read. A write may
/// have been made, so these words don't say it failed ([`Refusal::maybe_done`]).
fn unreadable(method: &str) -> &'static str {
    if method == "GET" {
        "Yoke couldn't read the project server's answer. Try again in a moment."
    } else {
        UNREAD_WRITE
    }
}

/// A 4xx that says "ask again later" (a timeout, too early, too many requests) rather than no.
fn retried(status: u16) -> bool {
    matches!(status, 408 | 425 | 429)
}

impl Project {
    pub fn new(relay: &str, room: &str, token: crate::relay::Token) -> Project {
        Project {
            url: format!("{}/api/projects/{room}", relay.trim_end_matches('/')),
            relay: relay.trim_end_matches('/').to_string(),
            token,
        }
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        most: u64,
    ) -> Result<Value, Refusal> {
        let unasked = |why: String| Refusal { code: None, why };
        let agent = ureq::AgentBuilder::new().timeout(SERVER_TIMEOUT).build();
        // A write carries an id the server runs once, so one whose answer was lost can go again.
        // A caller that may send the same write again later names its own.
        let body = body.map(|mut b| {
            if b.get("id").is_none() {
                b["id"] = json!(crate::store::new_id());
            }
            b
        });
        let writes = method != "GET";
        let mut tries = 0;
        // Whether a try sent the write, so it may have been taken whatever stops the next one.
        let mut sent = false;
        let unsure = |why: &str| unasked(format!("{UNSURE}. {why}"));
        loop {
            tries += 1;
            let token = (self.token)(&self.relay).map_err(|why| {
                if sent {
                    unsure(&why)
                } else {
                    unasked(why)
                }
            })?;
            let request = agent
                .request(method, &format!("{}{path}", self.url))
                .set("Authorization", &format!("Bearer {token}"));
            let answer = match &body {
                Some(b) => request.send_json(b),
                None => request.call(),
            };
            let failed = match answer {
                Ok(r) => {
                    return r.into_json().map_err(|e| {
                        crate::applog::write(&format!(
                            "the project server's answer to {method} {path} couldn't be read: {e}"
                        ));
                        unasked(unreadable(method).into())
                    })
                }
                Err(ureq::Error::Status(401, _)) if sent => {
                    return Err(unsure(SIGN_IN_AGAIN));
                }
                // The sign-in wasn't taken: like being signed out, the server wasn't asked.
                Err(ureq::Error::Status(401, _)) => {
                    return Err(unasked(SIGN_IN_AGAIN.into()));
                }
                // A timeout or a busy server is worth asking again, like a 5xx.
                Err(ureq::Error::Status(code, r)) if code < 500 && !retried(code) => {
                    let said: Value = r.into_json().unwrap_or_default();
                    let task = said["task"].as_str();
                    // It answered, so it has a code even when its body names none.
                    let named = said["error"].as_str().map(str::to_string);
                    let named = named.unwrap_or_else(|| format!("http_{code}"));
                    log_failure(&format!(
                        "the project server refused {method} {path}: {code} {named}{}",
                        task.map(|t| format!(" for {t}")).unwrap_or_default()
                    ));
                    return Err(Refusal {
                        why: refused(&named, task),
                        code: Some(named),
                    });
                }
                Err(ureq::Error::Status(code, _)) => {
                    sent = writes;
                    format!("it answered {code}")
                }
                Err(ureq::Error::Transport(t)) => {
                    // These two come before the request is written.
                    let connected = !matches!(
                        t.kind(),
                        ureq::ErrorKind::Dns | ureq::ErrorKind::ConnectionFailed
                    );
                    sent |= writes && connected;
                    t.kind().to_string()
                }
            };
            if tries == most {
                let start = if writes && !sent { NOT_SENT } else { NO_ANSWER };
                return Err(unasked(format!("{start}: {failed}.")));
            }
            std::thread::sleep(Duration::from_secs(tries));
        }
    }
}

impl Server for Project {
    fn person(&self) -> Option<String> {
        crate::auth::sub_claim(&(self.token)(&self.relay).ok()?)
    }
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.send(method, path, body, 3)
    }
    fn ask_once(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.send(method, path, body, 1)
    }
}

/// Every task bd holds by id, and every memory (`bd remember`) by key.
type Held = (BTreeMap<String, Task>, BTreeMap<String, String>);

/// bd for the project in `folder`, run with `path` as its PATH.
pub struct Bd {
    pub folder: PathBuf,
    pub path: String,
    /// The room of the project server this project moves to, or moved to.
    pub room: String,
}

impl Bd {
    fn ask(&self, args: &[&str], stdin: Option<&str>) -> Result<exec::Output, String> {
        // Either would point bd at some other project's tracker, whatever folder it runs in.
        let here = ["-u", "BEADS_DIR", "-u", "BEADS_DB", "bd"];
        let args: Vec<String> = here.iter().chain(args).map(|s| s.to_string()).collect();
        exec::run(Spec {
            program: "/usr/bin/env",
            args: &args,
            cwd: &self.folder,
            path: &self.path,
            stdin,
            timeout: BD_TIMEOUT,
        })
        .map_err(|e| {
            crate::applog::write(&format!("bd in {}: {e}", self.folder.display()));
            match e {
                exec::ExecError::Spawn(_) => format!(
                    "Yoke couldn't run bd in {}. Check that the folder is there.",
                    self.folder.display()
                ),
                exec::ExecError::Timeout { .. } => {
                    "bd took too long to answer. Try again in a moment.".into()
                }
            }
        })
    }

    fn run(&self, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
        let out = self.ask(args, stdin)?;
        if out.success() {
            return Ok(out.stdout);
        }
        // Never all it was given: a task's words may be in it.
        let what = args.iter().find(|a| !a.starts_with('-') && **a != "yoke");
        self.failed(what.unwrap_or(&""), &out);
        let folder = self.folder.display();
        Err(if read_only(&out) {
            format!("bd is read-only in {folder}.")
        } else {
            format!("bd couldn't do what Yoke asked in {folder}. Yoke's log says why.")
        })
    }

    /// Puts in Yoke's log why bd failed. Never bd's output, which may hold tasks.
    fn failed(&self, what: &str, out: &exec::Output) {
        log_failure(&self.failure(what, out));
    }

    fn failure(&self, what: &str, out: &exec::Output) -> String {
        let why = out.stderr.lines().find(|l| !l.trim().is_empty());
        format!(
            "bd {what} in {}: exit {:?}: {}",
            self.folder.display(),
            out.code,
            why.unwrap_or("it gave no reason")
        )
    }

    /// Yoke's own write to the copy. It stays on this Mac: every Mac's copy comes from the server.
    fn write(&self, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
        let mut all = vec!["--readonly=false", "--sandbox", "--actor", "yoke"];
        all.extend(args);
        let said = self.run(&all, stdin);
        crate::beads::wrote(&self.folder);
        said
    }

    fn export(&self) -> Result<Held, String> {
        let (mut tasks, mut memories) = (BTreeMap::new(), BTreeMap::new());
        for line in self.run(&["export", "--include-memories"], None)?.lines() {
            if !line.trim_start().starts_with('{') {
                continue;
            }
            let row: Row = serde_json::from_str(line).map_err(|e| unread("bd export", &e))?;
            if row.get("_type").is_some_and(|t| t == "memory") {
                let (Some(key), Some(text)) = (row["key"].as_str(), row["value"].as_str()) else {
                    return Err("bd gave a memory Yoke can't read.".into());
                };
                memories.insert(key.to_string(), text.to_string());
                continue;
            }
            // bd can list other records beside its tasks and memories.
            if row.get("_type").is_some_and(|t| t != "issue") {
                continue;
            }
            let task = Task::from_bd(row)?;
            tasks.insert(task.id.clone(), task);
        }
        Ok((tasks, memories))
    }

    /// The tasks made with `--ephemeral`, which bd's plain export and its lists leave out, and the ids
    /// of the other records made so, which aren't tasks.
    fn ephemeral(&self) -> Result<(BTreeMap<String, Task>, BTreeSet<String>), String> {
        let (mut tasks, mut others) = (BTreeMap::new(), BTreeSet::new());
        for line in self.run(&["export", "--all"], None)?.lines() {
            if !line.trim_start().starts_with('{') {
                continue;
            }
            let row: Row = serde_json::from_str(line).map_err(|e| unread("bd export", &e))?;
            let is = |k: &str| row.get(k) == Some(&Value::Bool(true));
            let kind = row.get("issue_type").and_then(Value::as_str);
            if !is("ephemeral") {
                continue;
            }
            if is("is_template") || kind.is_some_and(|k| BDS_OWN.contains(&k)) {
                others.extend(row.get("id").and_then(Value::as_str).map(str::to_string));
                continue;
            }
            let task = Task::from_bd(row)?;
            tasks.insert(task.id.clone(), task);
        }
        Ok((tasks, others))
    }

    /// The ids of the ordinary records that aren't tasks, which don't move. `export --all` can't say:
    /// it gives only the ephemeral one of two records under one id.
    fn hidden(&self) -> Result<BTreeSet<String>, String> {
        let bad = |e| unread("bd's hidden records", &e);
        let infra = self.run(&["export", "--include-infra"], None)?;
        let infra = infra.lines().filter(|l| l.trim_start().starts_with('{'));
        let mut rows: Vec<Value> =
            (infra.map(serde_json::from_str).collect::<Result<_, _>>()).map_err(bad)?;
        rows.retain(|r| {
            r["issue_type"]
                .as_str()
                .is_some_and(|k| BDS_OWN.contains(&k))
        });
        let list = [
            "list",
            "--include-templates",
            "--all",
            "--limit",
            "0",
            "--json",
        ];
        let listed: Vec<Value> = serde_json::from_str(&self.run(&list, None)?).map_err(bad)?;
        rows.extend(listed.into_iter().filter(|r| r["is_template"] == true));
        Ok((rows.iter().filter_map(|r| r["id"].as_str()))
            .map(str::to_string)
            .collect())
    }

    /// Everything that moves: what `export` gives, and the tasks it leaves out. bd before 1.4 took an
    /// ordinary and an ephemeral record under one id, gives each the other's comments, and an upgrade
    /// keeps both, so that is refused.
    fn all(&self) -> Result<Held, String> {
        let (tasks, memories) = self.export()?;
        let (mut all, others) = self.ephemeral()?;
        let hidden = match all.is_empty() {
            true => BTreeSet::new(),
            false => self.hidden()?,
        };
        let shared: Vec<&str> = (tasks.keys())
            .filter(|id| others.contains(*id) || all.contains_key(*id))
            .chain(hidden.iter().filter(|id| all.contains_key(*id)))
            .map(String::as_str)
            .collect();
        if !shared.is_empty() {
            return Err(format!(
                "bd has both an ordinary and an ephemeral record under the same id: {}. Nothing was moved. Leave one under each id, then try again.",
                few(&shared)
            ));
        }
        if !all.is_empty() && !self.keeps_ephemeral()? {
            let ids: Vec<&str> = all.keys().map(String::as_str).collect();
            return Err(format!(
                "This bd can't make a task created with --ephemeral an ordinary one: {}. Nothing was moved. Update bd, then try again.",
                few(&ids)
            ));
        }
        all.extend(tasks);
        Ok((all, memories))
    }

    /// Whether `update --persistent` makes an ephemeral task an ordinary one. Before 1.4 bd keeps it
    /// among the ephemeral ones, where no import reaches it any more.
    fn keeps_ephemeral(&self) -> Result<bool, String> {
        let said = self.run(&["version"], None)?;
        let version = said.lines().find_map(|l| l.strip_prefix("bd version "));
        let mut parts = version.unwrap_or_default().split(['.', ' ']);
        let mut next = || parts.next().and_then(|n| n.parse::<u32>().ok());
        Ok(next().zip(next()).is_some_and(|v| v >= (1, 4)))
    }

    /// Every status bd takes: its own and any the project configured.
    fn statuses(&self) -> Result<BTreeSet<String>, String> {
        let said = self.run(&["statuses", "--json"], None)?;
        let all: Value = serde_json::from_str(&said).map_err(|e| unread("bd statuses", &e))?;
        Ok(["built_in_statuses", "custom_statuses"]
            .into_iter()
            .flat_map(|k| all[k].as_array().cloned().unwrap_or_default())
            .filter_map(|s| s["name"].as_str().map(str::to_string))
            .collect())
    }

    /// Where bd says it keeps its files here. None where there is no bd.
    fn at(&self) -> Result<Option<PathBuf>, String> {
        let out = self.ask(&["where", "--json"], None)?;
        let said: Value = serde_json::from_str(&out.stdout).unwrap_or_default();
        if said["error"] == "no_beads_directory" {
            return Ok(None);
        }
        if let Some(at) = said["path"].as_str() {
            return Ok(Some(at.into()));
        }
        self.failed("where", &out);
        let folder = self.folder.display();
        Err(format!("Yoke couldn't ask bd where it keeps its files for {folder}. Check that bd works there, then try again."))
    }

    /// `at` and its settings file, whichever names lead to them.
    pub(crate) fn home(&self) -> Result<Option<Home>, String> {
        let Some(at) = self.at()? else {
            return Ok(None);
        };
        let real = |path: &Path| {
            path.canonicalize().map_err(|e| {
                let at = path.display().to_string();
                format!("Yoke couldn't find {at}: {}.", why_not(&at, &e))
            })
        };
        let folder = real(&at)?;
        let settings = folder.join("config.yaml");
        // bd does without one.
        let settings = match settings.exists() {
            true => real(&settings)?,
            false => settings,
        };
        Ok(Some(Home { folder, settings }))
    }

    fn config(&self) -> Result<PathBuf, String> {
        let at = self.at()?.ok_or_else(|| {
            let folder = self.folder.display();
            format!("bd has no files for {folder}.")
        })?;
        Ok(at.join("config.yaml"))
    }

    /// bd's settings file and what it says: nothing when bd does without it. One that can't be read
    /// is an error, so it is never taken for empty and written over.
    fn settings(&self) -> Result<(PathBuf, String), String> {
        let config = self.config()?;
        match std::fs::read_to_string(&config) {
            Ok(now) => Ok((config, now)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && config.is_symlink() => {
                Err(format!(
                    "bd's settings file {} is a link to a file that isn't there, so Yoke left it alone. Put that file back or remove the link, then try again.",
                    config.display()
                ))
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::NotFound
                    && config.parent().is_some_and(Path::is_dir) =>
            {
                Ok((config, String::new()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Err(format!(
                "Yoke can't read bd's settings in {}, so it left them alone. Save it as UTF-8, then try again.",
                config.display()
            )),
            Err(e) => Err(format!(
                "Yoke couldn't read bd's settings in {}: {}.",
                config.display(),
                why_not("bd's settings", &e)
            )),
        }
    }

    /// Replaces bd's settings in `config` with `text`, whole or not at all.
    fn set_settings(config: &Path, text: &str) -> Result<(), String> {
        replace(config, text).map_err(|e| {
            format!(
                "Yoke couldn't change bd's settings in {}, so they are as they were: {}.",
                config.display(),
                why_not("bd's settings", &e)
            )
        })
    }

    /// Whether bd refuses writes because it was shut for this project.
    pub(crate) fn shut_here(&self) -> Result<bool, String> {
        let (_, config) = self.settings()?;
        Ok(config
            .lines()
            .any(|l| l.trim_end() == lock_line(&self.room)))
    }

    /// The room bd is shut for, whichever project's it is. None when no move shut it.
    pub(crate) fn shut_for(&self) -> Result<Option<String>, String> {
        let (_, config) = self.settings()?;
        Ok(config.lines().find_map(|l| {
            let room = l.trim_end().strip_prefix(LOCK)?.strip_prefix(" (room ")?;
            Some(room.strip_suffix(')')?.to_string())
        }))
    }

    /// Makes bd refuse writes for this project, and checks that it does. A bd shut for another one is
    /// refused.
    pub(crate) fn lock(&self) -> Result<(), String> {
        let (config, now) = self.settings()?;
        if let Some(locked) = locked(&now, &self.room)? {
            Self::set_settings(&config, &locked)?;
        }
        // No task has this id, so a bd that doesn't refuse still changes nothing.
        let out = self.ask(&["update", "yoke-no-such-task", "--title", "x"], None)?;
        if !read_only(&out) {
            self.failed("update", &out);
            return Err("This bd can't be made read-only. Yoke's log says what it answered. Update bd, then try again.".into());
        }
        Ok(())
    }

    /// Lets bd take writes again, if it was shut for this project.
    pub(crate) fn unlock(&self) -> Result<(), String> {
        let (config, now) = self.settings()?;
        let open: String = now
            .split_inclusive('\n')
            .filter(|l| l.trim_end() != lock_line(&self.room))
            .collect();
        if open != now {
            Self::set_settings(&config, &open)?;
        }
        Ok(())
    }
}

/// Where a bd keeps its files, and the file its settings are in, which may be a link's target.
#[derive(Debug, Clone, PartialEq)]
pub struct Home {
    pub folder: PathBuf,
    pub settings: PathBuf,
}

/// Logs `line`, unless it was lately.
fn log_failure(line: &str) {
    static SAID: Mutex<BTreeMap<String, Instant>> = Mutex::new(BTreeMap::new());
    let mut said = SAID.lock().unwrap_or_else(|e| e.into_inner());
    if say_again(&mut said, line, Instant::now()) {
        crate::applog::write(line);
    }
}

/// Whether to log this again: at most once an hour, since a copy that can't be brought up to date fails
/// every 30 seconds.
fn say_again(said: &mut BTreeMap<String, Instant>, line: &str, now: Instant) -> bool {
    said.retain(|_, at| now.duration_since(*at) < Duration::from_secs(3600));
    let new = !said.contains_key(line);
    if new {
        said.insert(line.into(), now);
    }
    new
}

/// bd refused a write because it is shut, in its own words: another error may name a folder called
/// read-only.
fn read_only(out: &exec::Output) -> bool {
    !out.success() && out.stderr.contains("not allowed in read-only mode")
}

/// bd answered something that isn't what it was asked for. What was wrong with it goes to Yoke's log.
fn unread(what: &str, e: &serde_json::Error) -> String {
    crate::applog::write(&format!("{what}: {e}"));
    "bd gave an answer Yoke can't read. Yoke's log says more.".into()
}

/// Why a file couldn't be read or written, for the person. The system's own words go to Yoke's log,
/// after `what` it was.
pub(crate) fn why_not(what: &str, e: &std::io::Error) -> &'static str {
    log_failure(&format!("{what}: {e}"));
    match e.kind() {
        std::io::ErrorKind::StorageFull => "this Mac's disk is full",
        std::io::ErrorKind::PermissionDenied => "macOS doesn't let Yoke use it",
        _ => "Yoke's log says why",
    }
}

/// Puts `text` in the place of what `file` holds, once all of it is on the disk: a write that fails
/// part way leaves the file as it was. One that is a link stays one.
fn replace(file: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let real = match file.canonicalize() {
        Ok(real) => real,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => file.into(),
        Err(e) => return Err(e),
    };
    let next = real.with_extension(format!("yoke-{}.tmp", std::process::id()));
    let done = (|| {
        let mut to = std::fs::File::create(&next)?;
        if let Ok(now) = real.metadata() {
            to.set_permissions(now.permissions())?;
        }
        to.write_all(text.as_bytes())?;
        to.sync_all()?;
        std::fs::rename(&next, &real)
    })();
    if done.is_err() {
        let _ = std::fs::remove_file(&next);
    }
    done
}

fn lock_line(room: &str) -> String {
    format!("{LOCK} (room {room})")
}

/// bd's settings with writes refused for the project in `room`, or none when they already are.
fn locked(config: &str, room: &str) -> Result<Option<String>, String> {
    if let Some(line) = config.lines().find(|l| l.starts_with("readonly:")) {
        if line.trim_end() == lock_line(room) {
            return Ok(None);
        }
        if line.starts_with(LOCK) {
            return Err(TAKEN.into());
        }
        // Even one that says true: it wouldn't say whose bd this is, and could be taken out any time.
        return Err(
            "bd's config.yaml already sets readonly. Take that line out, then try again.".into(),
        );
    }
    let gap = if config.is_empty() || config.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    Ok(Some(format!("{config}{gap}{}\n", lock_line(room))))
}

/// A task as the server keeps it, with nothing in it that is empty, and its comments apart.
#[derive(Debug, Clone, PartialEq)]
struct Task {
    id: String,
    fields: Row,
    comments: Vec<Value>,
}

fn empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

/// `list` in one order, so two that hold the same read the same.
fn sort(list: &mut Value) {
    if let Some(items) = list.as_array_mut() {
        items.sort_by_key(|v| v.to_string());
    }
}

impl Task {
    /// A line of `bd export`. Anything in it that wouldn't be carried over is an error, never dropped.
    fn from_bd(row: Row) -> Result<Task, String> {
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .ok_or("bd gave a task with no id")?
            .to_string();
        let mut fields = Row::new();
        for (k, v) in &row {
            if FIELDS.contains(&k.as_str()) {
                fields.insert(k.clone(), v.clone());
            } else if !LEFT_OUT.contains(&k.as_str()) && !empty(v) {
                return Err(format!(
                    "{id} has a {k} in bd, which the project server doesn't keep."
                ));
            }
        }
        let listed = |k: &str| {
            row.get(k)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let mut others = Vec::new();
        for d in listed("dependencies") {
            if d["type"] != "parent-child" {
                others.push(json!({ "depends_on_id": d["depends_on_id"], "type": d["type"] }));
            } else if fields
                .insert("parent".into(), d["depends_on_id"].clone())
                .is_some()
            {
                return Err(format!(
                    "{id} is in two epics in bd. Take it out of one, then try again."
                ));
            }
        }
        fields.insert("dependencies".into(), others.into());
        let comments = listed("comments")
            .into_iter()
            .map(|c| json!({ "author": c["author"], "text": c["text"], "created_at": c["created_at"] }))
            .collect();
        Ok(Task {
            id,
            fields,
            comments,
        }
        .tidy())
    }

    /// A task the server sent. `names` are its members', whose ids it may have for who made a task.
    fn from_server(row: &Value, names: &BTreeMap<String, String>) -> Result<Task, String> {
        let mut fields = row
            .as_object()
            .cloned()
            .ok_or("The project server sent a task Yoke can't read.")?;
        let id = fields
            .remove("id")
            .and_then(|v| v.as_str().map(str::to_string));
        fields.retain(|k, _| FIELDS.contains(&k.as_str()) || k == "parent" || k == "dependencies");
        // The server's `done` is bd's `closed`.
        if fields.get("status").and_then(Value::as_str) == Some("done") {
            fields.insert("status".into(), json!("closed"));
            // bd gives a closed task with no time it closed the time it took it, so it would never
            // match: it closed when it last changed.
            if fields.get("closed_at").is_none_or(Value::is_null) {
                let at = fields.get("updated_at").cloned().unwrap_or_default();
                fields.insert("closed_at".into(), at);
            }
        }
        if let Some(name) = fields
            .get("created_by")
            .and_then(Value::as_str)
            .and_then(|by| names.get(by))
        {
            let name = json!(name);
            fields.insert("created_by".into(), name);
        }
        Ok(Task {
            id: id.ok_or("The project server sent a task with no id.")?,
            fields,
            comments: Vec::new(),
        }
        .tidy())
    }

    fn tidy(mut self) -> Task {
        self.fields.retain(|_, v| !empty(v));
        for k in ["labels", "dependencies"] {
            if let Some(list) = self.fields.get_mut(k) {
                sort(list);
            }
        }
        self
    }

    fn same(&self, other: &Task) -> bool {
        let seen = |t: &Task| {
            let mut fields = t.fields.clone();
            MADE.iter().for_each(|k| drop(fields.remove(*k)));
            fields
        };
        seen(self) == seen(other)
    }

    /// As the server takes it.
    fn to_send(&self) -> Value {
        let mut row = self.fields.clone();
        row.insert("id".into(), json!(self.id));
        row.insert(
            "comments".into(),
            self.comments.iter().map(with_room).collect(),
        );
        Value::Object(row)
    }

    /// As `bd import` takes it, with `comments` to add.
    fn to_bd(&self, comments: &[Value]) -> Value {
        let mut row = self.fields.clone();
        row.remove("parent");
        let deps: Vec<Value> = self
            .links()
            .into_iter()
            .map(|(on, kind)| json!({ "issue_id": self.id, "depends_on_id": on, "type": kind }))
            .collect();
        row.insert("dependencies".into(), deps.into());
        row.insert("comments".into(), comments.into());
        row.insert("id".into(), json!(self.id));
        row.insert("_type".into(), json!("issue"));
        Value::Object(row)
    }

    /// What it is linked to and how, its epic included, as bd holds both.
    fn links(&self) -> BTreeSet<(String, String)> {
        let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
        let mut links: BTreeSet<_> = self
            .fields
            .get("dependencies")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|d| (text(&d["depends_on_id"]), text(&d["type"])))
            .collect();
        links.extend(
            self.fields
                .get("parent")
                .map(|p| (text(p), "parent-child".to_string())),
        );
        links
    }

    fn labels(&self) -> BTreeSet<String> {
        self.fields
            .get("labels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| l.as_str().map(str::to_string))
            .collect()
    }
}

/// A comment too long for the server only because of the pictures written into it, with a note in each
/// one's place. The pictures stay in bd, whose copy of a comment is never replaced.
fn with_room(comment: &Value) -> Value {
    let text = comment["text"].as_str().unwrap_or_default();
    if text.encode_utf16().count() <= COMMENT_MAX {
        return comment.clone();
    }
    static PICTURE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+")
            .expect("a fixed pattern")
    });
    let mut comment = comment.clone();
    comment["text"] = json!(PICTURE.replace_all(text, PICTURE_NOTE));
    comment
}

/// What an import brought over.
#[derive(Debug, Clone, PartialEq)]
pub struct Moved {
    pub tasks: u64,
    pub comments: u64,
    pub memories: u64,
    /// The last event of the import: where `mirror` starts.
    pub seq: u64,
}

/// How an import that didn't go through ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Failed {
    /// Nothing moved, and nothing sent so far can still finish it. bd is as it was.
    Unmoved {
        why: String,
        /// Whether copies already sent may still be on the server, out of every member's sight.
        left: bool,
        /// bd couldn't be opened again, which `why` says.
        shut: bool,
    },
    /// The server has the tasks: this import's answer was lost, or an earlier one finished. bd is
    /// read-only.
    OnServer,
    /// Only the server knows, and it didn't say, for this reason. bd is read-only, since two places
    /// that both take writes is what must not happen.
    Unknown(String),
}

/// Moves the project's tasks and memories from bd to the server, once. bd is made read-only first, so nothing changes
/// under it, and stays so. The server's copy is compared with bd before it counts; when anything
/// fails before that, bd is as it was and the import can be run again. `earlier` is whether an import
/// was started before and how it ended isn't known.
pub fn import(bd: &Bd, server: &dyn Server, earlier: bool) -> Result<Moved, Failed> {
    let earlier = match bd.shut_here() {
        // Shut for this project already: an import was started, whatever is known of it.
        Ok(shut) => earlier || shut,
        Err(_) if earlier => true,
        Err(why) => {
            return Err(Failed::Unmoved {
                why,
                left: false,
                shut: false,
            })
        }
    };
    let mut sent = false;
    let mut finishing = false;
    let why = match try_import(bd, server, &mut sent, &mut finishing) {
        Ok(moved) => return Ok(moved),
        Err(r) if r.code.as_deref() == Some("tasks_on_server") => {
            return Err(keep_shut(bd, Failed::OnServer))
        }
        Err(r) => match r.gone() {
            Some(why) => return Err(gone(bd, why)),
            None => r.why,
        },
    };
    let unsure = earlier || finishing;
    Err(match unsure || sent {
        true => take_back(bd, server, unsure, why),
        false => unmoved(bd, why, false),
    })
}

/// Settles an import started before without going on with it, for this reason. The server has it all,
/// or drops what it was sent.
pub fn settle(bd: &Bd, server: &dyn Server, why: String) -> Failed {
    take_back(bd, server, true, why)
}

/// Drops what an import that failed for this reason sent. `unsure` is whether the server may have
/// finished it all the same.
fn take_back(bd: &Bd, server: &dyn Server, unsure: bool, why: String) -> Failed {
    // An empty first batch drops what was sent and the import it belonged to. So once it is taken, a
    // finish still on its way finds nothing to finish.
    let left = match server.ask("POST", "/import", Some(json!({ "first": true }))) {
        Ok(_) => false,
        Err(r) if r.code.as_deref() == Some("tasks_on_server") => {
            return keep_shut(bd, Failed::OnServer)
        }
        Err(r) => match r.gone() {
            Some(why) => return gone(bd, why),
            None if unsure => {
                // Refused for a viewer's role before whose project it is: a viewer is never its owner.
                let why = match r.code.as_deref() {
                    Some("viewer") => NOT_THEIRS.into(),
                    _ => of_move(r.why, UNREAD),
                };
                return keep_shut(bd, Failed::Unknown(why));
            }
            None => true,
        },
    };
    // By here it is known that nothing sent counts.
    unmoved(bd, of_move(why, UNREAD_MOVE), left)
}

/// `why`, said of one write of a move, as said of the move: without whether that write was made,
/// and as `unread` when its answer couldn't be read.
fn of_move(why: String, unread: &str) -> String {
    match why.strip_prefix(UNSURE).and_then(|w| w.strip_prefix(". ")) {
        Some(reason) => reason.to_string(),
        None if why == UNREAD_WRITE => unread.to_string(),
        None => why,
    }
}

/// Nothing moved, for this reason: bd takes writes again, when it can be made to.
fn unmoved(bd: &Bd, why: String, left: bool) -> Failed {
    let (why, shut) = match bd.unlock() {
        Ok(()) => (why, false),
        Err(_) if !bd.folder.exists() => (NO_FOLDER.to_string(), true),
        Err(e) => (format!("{why} bd may still be read-only: {e}"), true),
    };
    Failed::Unmoved { why, left, shut }
}

const ROOM_GONE: &str = "Sharing for this project was stopped, so its project server holds nothing of it, and nothing was moved. To move the project, share it again first.";

const ERASED: &str = "The account this project was being moved with was deleted, and what its project server held with it, so nothing was moved. The only copy is the one on this Mac.";

/// The server holds nothing of the project for good, for this reason: no import can finish there any
/// more, whatever became of an earlier one, so bd here has the only copy.
fn gone(bd: &Bd, why: &str) -> Failed {
    unmoved(bd, why.into(), false)
}

/// Said while it isn't known whether anything was moved.
const UNREAD: &str = "Yoke couldn't read the project server's answer.";

const UNREAD_MOVE: &str =
    "Yoke couldn't read the project server's answer, so nothing was moved. Try again in a moment.";

pub(crate) const NO_FOLDER: &str = "Nothing was moved, but Yoke can't find the project's folder, so bd there may still be read-only. Once the folder is back, Yoke opens it.";

/// `end`, with bd read-only.
fn keep_shut(bd: &Bd, end: Failed) -> Failed {
    if let Err(e) = bd.lock() {
        crate::applog::write(&format!("bd in {}: {e}", bd.folder.display()));
    }
    end
}

/// The import itself. `sent` is set once anything was sent, `finishing` once the finish was asked for.
fn try_import(
    bd: &Bd,
    server: &dyn Server,
    sent: &mut bool,
    finishing: &mut bool,
) -> Result<Moved, Refusal> {
    let here = |why| Refusal { code: None, why };
    // Asked before bd is touched: it may have moved already, or the server be out of reach.
    server.ask("GET", "/import?after=0", None)?;
    bd.lock().map_err(here)?;
    let held = bring(bd, server, sent).map_err(here)?;
    let count = |of: &str| held[of].as_u64().unwrap_or_default();
    let (tasks, comments, memories) = (count("tasks"), count("comments"), count("memories"));
    // Once: sent again, it could finish the move long after everything was stopped. Without an
    // answer, `import` finds out how it ended.
    let done = server.ask_once("POST", "/import/finish", Some(held));
    *finishing = !matches!(&done, Err(r) if r.code.as_deref() == Some(NEVER_SENT));
    let done = done?;
    Ok(Moved {
        tasks,
        comments,
        memories,
        seq: done["seq"].as_u64().unwrap_or_default(),
    })
}

/// Whether an import finished, so the project is the server's. bd's own read-only line can't say: it
/// is there from the import's start, and stays when the end of one couldn't be learned.
pub(crate) fn finished(server: &dyn Server) -> Result<bool, String> {
    match server.ask("GET", "/import?after=0", None) {
        Ok(_) => Ok(false),
        Err(r) if r.code.as_deref() == Some("tasks_on_server") => Ok(true),
        Err(r) => Err(r.why),
    }
}

/// Sends every task and memory to the server and compares what it holds with bd. Returns its counts of them.
fn bring(bd: &Bd, server: &dyn Server, sent: &mut bool) -> Result<Value, String> {
    let as_sent = |(key, text): (&String, &String)| json!({ "key": key, "text": text });
    let (tasks, memories) = bd.all()?;
    let tasks: Vec<Value> = tasks.values().map(Task::to_send).collect();
    let memories: Vec<Value> = memories.iter().map(as_sent).collect();
    let mut held = json!({});
    *sent = true;
    for (n, batch) in batches(&tasks).into_iter().enumerate() {
        let mut body = json!({ "tasks": batch });
        if n == 0 {
            body["first"] = json!(true);
        }
        held = server.ask("POST", "/import", Some(body))?;
    }
    for batch in batches(&memories) {
        held = server.ask("POST", "/import", Some(json!({ "memories": batch })))?;
    }

    // Read both again, so this compares what the server holds with what bd holds now.
    let mut there: BTreeMap<String, Value> = BTreeMap::new();
    let mut remembered: BTreeMap<String, Value> = BTreeMap::new();
    let mut after = json!(0);
    while !after.is_null() {
        let page = server.ask("GET", &format!("/import?after={after}"), None)?;
        for t in page["tasks"].as_array().into_iter().flatten() {
            there.insert(t["id"].as_str().unwrap_or_default().into(), t.clone());
        }
        for m in page["memories"].as_array().into_iter().flatten() {
            remembered.insert(m["key"].as_str().unwrap_or_default().into(), m.clone());
        }
        if !page["next"].is_null() && page["next"].as_u64() <= after.as_u64() {
            return Err("The project server sent the same tasks twice.".into());
        }
        after = page["next"].clone();
    }
    let (here, memories) = bd.all()?;
    let here: BTreeMap<String, Value> = here
        .iter()
        .map(|(id, t)| (id.clone(), t.to_send()))
        .collect();
    let memories: BTreeMap<String, Value> =
        memories.iter().map(|m| (m.0.clone(), as_sent(m))).collect();
    let mut differ = unlike(&here, &there);
    differ.extend(unlike(&memories, &remembered));
    if !differ.is_empty() {
        return Err(format!(
            "The project server's copy doesn't match bd for {}. Nothing was moved.",
            few(&differ)
        ));
    }
    let comments: usize = here
        .values()
        .map(|t| t["comments"].as_array().map_or(0, Vec::len))
        .sum();
    let counts = [
        ("tasks", here.len()),
        ("comments", comments),
        ("memories", memories.len()),
    ];
    if counts.iter().any(|(k, n)| held[k] != json!(n)) {
        return Err("The project server's count doesn't match bd's. Nothing was moved.".into());
    }
    Ok(held)
}

/// What isn't the same in both, by its id or key.
fn unlike<'a>(a: &'a BTreeMap<String, Value>, b: &'a BTreeMap<String, Value>) -> Vec<&'a str> {
    let ids: BTreeSet<&String> = a.keys().chain(b.keys()).collect();
    ids.into_iter()
        .filter(|id| a.get(*id) != b.get(*id))
        .map(String::as_str)
        .collect()
}

fn few(ids: &[&str]) -> String {
    match ids.len() {
        0..=5 => ids.join(", "),
        n => format!("{} and {} more", ids[..5].join(", "), n - 5),
    }
}

/// `tasks` in batches the server takes. Always at least one, so a project with no tasks moves too.
fn batches(tasks: &[Value]) -> Vec<Vec<&Value>> {
    let mut all = vec![Vec::new()];
    let mut bytes = 0;
    for t in tasks {
        let size = t.to_string().len();
        let last = all.last().map_or(0, Vec::len);
        if last == BATCH_TASKS || (last > 0 && bytes + size > BATCH_BYTES) {
            all.push(Vec::new());
            bytes = 0;
        }
        bytes += size;
        if let Some(batch) = all.last_mut() {
            batch.push(t);
        }
    }
    all
}

/// How bd came to match the server.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Mirrored {
    /// The newest event bd has: ask from here next time.
    pub seq: u64,
    /// Tasks and memories bd had in a version the server never did, now back to what the server says.
    /// Someone changed them in bd, or this bd missed a change made before the import.
    pub put_back: Vec<String>,
    /// Tasks with comments the server doesn't have. The comments are left in bd.
    pub comments_only_in_bd: Vec<String>,
    /// Tasks and memories in bd that the server doesn't have. They are left there for a person to look at.
    pub only_in_bd: Vec<String>,
    /// Tasks whose status on the server bd has no word for, with that status. bd keeps what it had.
    pub status_bd_lacks: Vec<(String, String)>,
    /// Tasks bd was sent the server's version of but didn't take as it was, such as one linked to a
    /// task bd doesn't have.
    pub not_taken: Vec<String>,
    /// Why bd, written, still doesn't match the server, if it doesn't. What was found above holds.
    pub error: Option<String>,
}

/// Makes bd say what the server says. `since` is the newest event bd has from last time.
pub fn mirror(bd: &Bd, server: &dyn Server, since: u64) -> Result<Mirrored, NotMirrored> {
    mirror_while(bd, server, since, &|| true)
}

/// Why a [`mirror_while`] didn't bring bd up to date.
#[derive(Debug, Clone, PartialEq)]
pub enum NotMirrored {
    /// Everything was stopped first, so bd wasn't written.
    Stopped,
    /// What went wrong, as the host reads it.
    Failed(String),
}

impl From<String> for NotMirrored {
    fn from(why: String) -> Self {
        NotMirrored::Failed(why)
    }
}

impl From<&str> for NotMirrored {
    fn from(why: &str) -> Self {
        NotMirrored::Failed(why.into())
    }
}

impl From<Refusal> for NotMirrored {
    fn from(r: Refusal) -> Self {
        NotMirrored::Failed(r.why)
    }
}

/// [`mirror`], ending with [`NotMirrored::Stopped`] once `go_on` says to stop: before each task,
/// before the memories are read, and once more before bd is written, which happens only after
/// everything was read, so a mirror that stops writes nothing to bd.
pub fn mirror_while(
    bd: &Bd,
    server: &dyn Server,
    since: u64,
    go_on: &dyn Fn() -> bool,
) -> Result<Mirrored, NotMirrored> {
    bd.lock()?;
    let mut done = Mirrored {
        seq: since,
        ..Default::default()
    };
    let members = server.ask("GET", "/members", None)?;
    let names: BTreeMap<String, String> = members["members"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m["id"].as_str()?.into(), m["name"].as_str()?.into())))
        .collect();

    let mut comments: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut forgotten = BTreeSet::new();
    loop {
        let page = server.ask("GET", &format!("/events?since={}", done.seq), None)?;
        for e in page["events"].as_array().into_iter().flatten() {
            if e["kind"] == "memory" && e["data"]["text"].is_null() {
                forgotten.insert(e["ref"].as_str().unwrap_or_default().to_string());
            }
            if e["kind"] != "comment" {
                continue;
            }
            let on = comments
                .entry(e["ref"].as_str().unwrap_or_default().into())
                .or_default();
            on.push(comment_of(e, &names));
        }
        let seq = page["seq"]
            .as_u64()
            .ok_or("The project server sent events Yoke can't read.")?;
        let more = page["more"] == true;
        if more && seq <= done.seq {
            return Err("The project server sent the same events twice.".into());
        }
        done.seq = seq;
        if !more {
            break;
        }
    }

    let sent = server.ask("GET", "/tasks", None)?;
    let counts = sent["comments"].as_object().ok_or(
        "The project server doesn't say how many comments its tasks have. It needs updating.",
    )?;
    let sent = sent["tasks"]
        .as_array()
        .ok_or("The project server sent tasks Yoke can't read.")?;
    let (here, remembered) = bd.export()?;
    let statuses = bd.statuses()?;
    // Read once a task isn't among bd's ordinary ones.
    let mut ephemeral: Option<BTreeMap<String, Task>> = None;
    let mut to_keep = Vec::new();
    let mut rows = String::new();
    let mut wanted = Vec::new();
    let mut known = BTreeSet::new();
    // bd is written only once everything is read, so a mirror stopped part way writes nothing.
    let mut prepared = Vec::new();
    for row in sent {
        if !go_on() {
            return Err(NotMirrored::Stopped);
        }
        let task = Task::from_server(row, &names)?;
        known.insert(task.id.clone());
        if let Some(status) = task.fields.get("status").and_then(Value::as_str) {
            if !statuses.contains(status) {
                done.status_bd_lacks
                    .push((task.id.clone(), status.to_string()));
                continue;
            }
        }
        let mut held = here.get(&task.id);
        // One made with `--ephemeral`: bd takes no ordinary task beside it, so it becomes one.
        let made_ephemeral = held.is_none() && {
            if ephemeral.is_none() {
                ephemeral = Some(match bd.keeps_ephemeral()? {
                    true => bd.ephemeral()?.0,
                    false => BTreeMap::new(),
                });
            }
            held = ephemeral.as_ref().and_then(|e| e.get(&task.id));
            held.is_some()
        };
        if made_ephemeral {
            to_keep.push(task.id.clone());
        }
        let differs = !held.is_some_and(|h| h.same(&task));
        let mut said = comments.remove(&task.id).unwrap_or_default();
        let has = |c: &Value| held.is_some_and(|h| h.comments.iter().any(|h| same_comment(h, c)));
        said.retain(|c| !has(c));
        let in_bd = held.map_or(0, |h| h.comments.len()) + said.len();
        let on_server = counts
            .get(&task.id)
            .and_then(Value::as_u64)
            .unwrap_or_default() as usize;
        if in_bd > on_server {
            done.comments_only_in_bd.push(task.id.clone());
        }
        let changed = row["seq"].as_u64().is_some_and(|seq| seq > since);
        let ask = || server.ask("GET", &format!("/tasks/{}", task.id), None);
        if in_bd < on_server {
            let all = ask()?;
            let all = all["comments"].as_array().into_iter().flatten();
            said = all
                .map(|e| comment_of(e, &names))
                .filter(|c| !has(c))
                .collect();
        }
        // Making it ordinary may date it as changed, so it is written even when it is the same.
        if !differs && said.is_empty() && !made_ephemeral {
            continue;
        }
        own_ids(&task.id, &mut said, &here);
        if differs {
            let forced = match held {
                Some(held) if changed => !versions(&ask()?, &names)?.iter().any(|v| v.same(held)),
                _ => !changed,
            };
            if forced {
                done.put_back.push(task.id.clone());
            }
            if let Some(held) = held {
                prepared.push((held.clone(), task.clone()));
            }
        }
        rows += &format!("{}\n", task.to_bd(&said));
        wanted.push(task);
    }
    done.only_in_bd = here.into_keys().filter(|id| !known.contains(id)).collect();

    if !go_on() {
        return Err(NotMirrored::Stopped);
    }
    let sent = server.ask("GET", "/memories", None)?;
    let sent = sent["memories"]
        .as_array()
        .ok_or("The project server sent memories Yoke can't read.")?;
    let mut memories = BTreeMap::new();
    for m in sent {
        let (Some(key), Some(text)) = (m["key"].as_str(), m["text"].as_str()) else {
            return Err("The project server sent a memory Yoke can't read.".into());
        };
        memories.insert(key.to_string(), text.to_string());
        if remembered.get(key).map(String::as_str) == Some(text) {
            continue;
        }
        if m["seq"].as_u64().is_some_and(|seq| seq <= since) {
            done.put_back.push(key.into());
        }
        rows += &format!(
            "{}\n",
            json!({ "_type": "memory", "key": key, "value": text })
        );
    }
    let mut forget = Vec::new();
    for key in remembered.into_keys().filter(|k| !memories.contains_key(k)) {
        if forgotten.contains(&key) {
            forget.push(key);
        } else {
            done.only_in_bd.push(key);
        }
    }
    if !go_on() {
        return Err(NotMirrored::Stopped);
    }
    for id in &to_keep {
        bd.write(&["update", "--persistent", "--", id], None)?;
    }
    for (held, task) in &prepared {
        prepare(bd, held, task)?;
    }
    for key in &forget {
        bd.write(&["forget", "--", key], None)?;
    }
    if rows.is_empty() {
        return Ok(done);
    }
    bd.write(&["import", "--allow-stale", "-"], Some(&rows))?;
    let (now, remembered) = bd.export()?;
    done.not_taken = wanted
        .iter()
        .filter(|t| !now.get(&t.id).is_some_and(|n| n.same(t)))
        .map(|t| t.id.clone())
        .collect();
    // A task bd refused differs on every later run with no change since: that isn't a bd edit.
    done.put_back.retain(|id| !done.not_taken.contains(id));
    let wrong: Vec<&str> = memories
        .iter()
        .filter(|(key, text)| remembered.get(*key) != Some(*text))
        .map(|(key, _)| key.as_str())
        .collect();
    // bd was written: what this pass found holds, beside why bd still differs.
    if !wrong.is_empty() {
        done.error = Some(format!(
            "bd didn't take the project server's version of {}.",
            few(&wrong)
        ));
    }
    Ok(done)
}

/// A comment event as bd holds a comment.
fn comment_of(e: &Value, names: &BTreeMap<String, String>) -> Value {
    let said = &e["data"];
    if said["imported"] == true {
        return json!({ "author": said["author"], "text": said["text"], "created_at": said["created_at"] });
    }
    let by = e["by"].as_str().unwrap_or_default();
    let name = names.get(by).map(String::as_str);
    let author = e["agent"].as_str().or(name).unwrap_or(by);
    json!({ "author": author, "text": said["text"], "created_at": utc(e["at"].as_u64().unwrap_or_default()) })
}

/// Give each comment in `said` that bd already holds under another task (one renamed in bd) an
/// id of its own. bd 1.4 makes a comment's id from the task it was first written on and keeps it
/// through a rename, and ids are unique across tasks, so putting it back on its first task
/// otherwise fails as a duplicate. The id comes from the comment and the tasks that hold it, so
/// the next mirror gives the same one, and a second rename a new one.
fn own_ids(task: &str, said: &mut [Value], here: &BTreeMap<String, Task>) {
    use sha2::{Digest, Sha256};
    for c in said.iter_mut() {
        let holders: Vec<&str> = (here.values())
            .filter(|t| t.id != task && t.comments.iter().any(|h| same_comment(h, c)))
            .map(|t| t.id.as_str())
            .collect();
        if holders.is_empty() {
            continue;
        }
        let h = Sha256::digest(format!("{task}\n{c}\n{}", holders.join("\n")));
        let x: String = h[..16].iter().map(|b| format!("{b:02x}")).collect();
        c["id"] = json!(format!(
            "{}-{}-8{}-a{}-{}",
            &x[..8],
            &x[8..12],
            &x[13..16],
            &x[17..20],
            &x[20..32]
        ));
    }
}

/// Whether bd's comment `held` is the server's `c`. Its author may have a new name since, and bd still has
/// the pictures of one that was sent without them.
fn same_comment(held: &Value, c: &Value) -> bool {
    let noted = c["text"].as_str().is_some_and(|t| t.contains(PICTURE_NOTE));
    held["created_at"] == c["created_at"]
        && (held["text"] == c["text"] || (noted && held["author"] == c["author"]))
}

/// Every version of a task the server has had, from `GET /tasks/<id>`.
fn versions(task: &Value, names: &BTreeMap<String, String>) -> Result<Vec<Task>, String> {
    let mut now = Row::new();
    let mut all = Vec::new();
    for e in task["changes"].as_array().into_iter().flatten() {
        now.extend(e["data"].as_object().cloned().unwrap_or_default());
        now.insert("id".into(), e["ref"].clone());
        all.push(Task::from_server(&json!(now), names)?);
    }
    Ok(all)
}

/// `YYYY-MM-DDTHH:MM:SSZ` for epoch milliseconds, as bd writes a time.
pub(crate) fn utc(ms: u64) -> String {
    let (y, mo, d) = crate::said::civil((ms / 86_400_000) as i64);
    let s = ms / 1000 % 86_400;
    format!(
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}Z",
        s / 3600,
        s / 60 % 60,
        s % 60
    )
}

/// Changes what `bd import` leaves as it was on a task bd already has: labels and links to take away, and
/// its due and defer dates. The import comes after, so it has the last word on the rest.
fn prepare(bd: &Bd, held: &Task, next: &Task) -> Result<(), String> {
    for label in held.labels().difference(&next.labels()) {
        bd.write(&["label", "remove", "--", &held.id, label], None)?;
    }
    for (on, _) in held.links().difference(&next.links()) {
        bd.write(&["dep", "remove", "--", &held.id, on], None)?;
    }
    for (field, flag) in [("due_at", "--due"), ("defer_until", "--defer")] {
        let next = next.fields.get(field);
        if held.fields.get(field) != next {
            let to = next.and_then(Value::as_str).unwrap_or_default();
            bd.write(&["update", &format!("{flag}={to}"), "--", &held.id], None)?;
        }
    }
    Ok(())
}

/// The id of the room that is `project`'s server, once it has moved there.
pub fn room_of(dir: &Path, project: &str) -> Result<Option<String>, String> {
    Ok(crate::server_move::moved(dir, project)?.map(|b| b.room))
}

/// The server `project` moved to, asked with the signed-in person's token.
pub fn server_for(dir: &Path, project: &str) -> Result<Project, String> {
    let b = crate::server_move::moved(dir, project)?
        .ok_or("This project isn't on a project server.")?;
    if !crate::relay::trusted(&b.relay, &crate::relay::base()) {
        return Err(crate::rooms::UNTRUSTED.into());
    }
    Ok(Project::new(&b.relay, &b.room, crate::relay::clerk_token()))
}

/// Saves `text` under `key` on the project server for `agent` (none for the person signed in), or
/// forgets the memory under `key` when `text` is none. `id` names the write, so the same request
/// sent again is run once. A refusal keeps the server's code, so a caller can tell one it named
/// from no answer at all.
pub fn remember(
    server: &dyn Server,
    id: &str,
    agent: Option<&str>,
    key: &str,
    text: Option<&str>,
) -> Result<(), Refusal> {
    let mut body = json!({ "id": id, "key": key, "text": text });
    if let Some(agent) = agent {
        body["agent"] = json!(agent);
    }
    match server.ask("POST", "/memories", Some(body)) {
        Ok(_) => Ok(()),
        Err(r) => Err(Refusal {
            code: r.code.clone(),
            why: match r.code.as_deref() {
                Some("no_memory") => format!("No memory is saved under mem-{key}."),
                Some("bad_text") => "The project server can't keep a memory that long.".into(),
                Some("viewer") => "Viewers can't save memories.".into(),
                Some("tasks_not_here") => {
                    "This project's memories aren't on its server yet.".into()
                }
                _ => board::words(r),
            },
        }),
    }
}

#[cfg(test)]
pub(crate) mod tests;
