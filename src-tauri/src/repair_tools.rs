//! What a repair session (Fix with Claude) can do: six tools for the agents of one project on this
//! Mac. It has no shell and no other way to touch files, so the limits hold whatever it is told
//! and whatever its own settings allow.
//!
//! - No tool takes a kitchen, a folder or a path. `Tools::open` binds the session to one, and each
//!   call checks that it is still the project's. An argument a tool doesn't name is refused.
//! - Files are only looked at from outside (`lstat`): nothing here opens one, or follows a link.
//! - Answers are built from codes, numbers and names written here. Kitchen's own words, and the
//!   words of any error, are dropped: they can hold what the session isn't to see.
//! - A tool that changes something waits for the person's press in Yoke's own window (`Repairs`),
//!   and then checks the kitchen and Stop once more.
//!
//! Nothing starts a session yet.

use crate::agents_start::{self, Progress, Started};
use crate::bridge::KitchenBridge;
use crate::stop::Stop;
use crate::store::LOCAL;
use serde::Serialize;
use serde_json::{json, Value};
use std::fs::Metadata;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;

/// The mode Kitchen gives its folder for one project's agents: nobody else can look inside.
const OWNER_ONLY: u32 = 0o700;

/// How often a waiting question looks whether the session or Yoke was stopped.
const LOOK_AGAIN: Duration = Duration::from_millis(200);

/// What Kitchen needs in that folder.
const NEEDED: [&str; 10] = [
    "project.json",
    "state.json",
    "attempt.json",
    "kitchen.db",
    "supervisor.lock",
    "binding.key",
    "archive.jsonl",
    "agents",
    "events",
    "notes",
];

/// The codes of a start that a session may read: Kitchen's own, and Yoke's.
const START_CODES: [&str; 23] = [
    "suspended",
    "closed",
    "nothing_saved",
    "stopped",
    "not_signed_in",
    "runtime_missing",
    "folder_missing",
    "conversation_missing",
    "conversation_unreadable",
    "binding_unknown",
    "binding_mismatch",
    "version_unsupported",
    "supervisor_older",
    "survivor_unknown",
    "start_timed_out",
    "still_exiting",
    "busy",
    "disk_full",
    "lead_not_ready",
    "lead_blocked",
    "lead_paused",
    "setup_cancelled",
    "unreachable",
];

/// One of Yoke's own buttons that a session can bring up. Only the person presses it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Button {
    SignIn,
    InstallClaude,
    UpdateYoke,
}

impl Button {
    const ALL: [(&'static str, Button); 3] = [
        ("sign_in", Button::SignIn),
        ("install_claude", Button::InstallClaude),
        ("update_yoke", Button::UpdateYoke),
    ];
}

/// What Yoke's window puts in front of the person for a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Wanted {
    /// May it start the agents again?
    Start,
    /// May it make their folder owner-only again?
    Permissions,
    Button {
        button: Button,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shown {
    pub id: String,
    pub project: String,
    #[serde(flatten)]
    pub wanted: Wanted,
}

struct Waiting {
    shown: Shown,
    /// The session it came from.
    session: String,
    answer: Option<bool>,
}

/// What sessions wait for the person to press.
#[derive(Default)]
pub struct Repairs {
    waiting: Mutex<Vec<Waiting>>,
    answered: Condvar,
    changed: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Repairs {
    fn waiting(&self) -> MutexGuard<'_, Vec<Waiting>> {
        self.waiting.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `f()` whenever what the window shows changes.
    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.changed.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(f));
    }

    /// Take every button away whenever everything is stopped: each starts work. A question's own
    /// wait ends with Stop.
    pub fn follow(self: &Arc<Self>, stop: &Arc<Stop>) {
        let (me, stopped) = (Arc::clone(self), Arc::downgrade(stop));
        stop.watch(move || {
            if stopped.upgrade().is_some_and(|s| s.is_stopped()) {
                me.drop_buttons();
            }
        });
    }

    fn drop_buttons(&self) {
        let before = self.waiting().len();
        self.waiting()
            .retain(|w| !matches!(w.shown.wanted, Wanted::Button { .. }));
        if self.waiting().len() != before {
            self.tell();
        }
    }

    fn tell(&self) {
        if let Some(f) = &*self.changed.lock().unwrap_or_else(|e| e.into_inner()) {
            f();
        }
    }

    /// What to show, oldest first.
    pub fn shown(&self) -> Vec<Shown> {
        (self.waiting().iter())
            .filter(|w| w.answer.is_none())
            .map(|w| w.shown.clone())
            .collect()
    }

    /// The person's press in Yoke's window. False when nothing by that id waits any more.
    pub fn answer(&self, id: &str, yes: bool) -> bool {
        let known = {
            let mut waiting = self.waiting();
            let Some(at) = (waiting.iter()).position(|w| w.shown.id == id && w.answer.is_none())
            else {
                return false;
            };
            if matches!(waiting[at].shown.wanted, Wanted::Button { .. }) {
                waiting.remove(at);
            } else {
                waiting[at].answer = Some(yes);
            }
            true
        };
        self.answered.notify_all();
        self.tell();
        known
    }

    /// Put `wanted` in front of the person; none when that session has the same up already.
    fn put(&self, session: &str, project: &str, wanted: Wanted) -> Option<String> {
        let id = crate::store::new_id();
        {
            let mut waiting = self.waiting();
            if (waiting.iter()).any(|w| w.session == session && w.shown.wanted == wanted) {
                return None;
            }
            waiting.push(Waiting {
                shown: Shown {
                    id: id.clone(),
                    project: project.into(),
                    wanted,
                },
                session: session.into(),
                answer: None,
            });
        }
        self.tell();
        Some(id)
    }

    /// Wait for the press on `id`, or for `over`, which counts as a no.
    fn wait(&self, id: &str, over: &dyn Fn() -> bool) -> bool {
        let mut waiting = self.waiting();
        let yes = loop {
            let Some(at) = waiting.iter().position(|w| w.shown.id == id) else {
                break false;
            };
            if over() {
                waiting.remove(at);
                break false;
            }
            if let Some(yes) = waiting[at].answer {
                waiting.remove(at);
                break yes;
            }
            waiting = (self.answered.wait_timeout(waiting, LOOK_AGAIN))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        };
        drop(waiting);
        self.tell();
        yes
    }

    fn forget(&self, session: &str) {
        self.waiting().retain(|w| w.session != session);
        self.answered.notify_all();
        self.tell();
    }
}

/// A tool's name, what the session is told of it, and the JSON Schema of its arguments.
#[derive(Debug, Serialize)]
pub struct Spec {
    pub name: &'static str,
    pub description: &'static str,
    #[serde(rename = "inputSchema")]
    pub input: Value,
}

const RUN_CHECKS: &str = "run_checks";
const READ_STATE: &str = "read_state";
const READ_FILES: &str = "read_files";
const START_AGENTS: &str = "start_agents";
const RESTORE_PERMISSIONS: &str = "restore_folder_permissions";
const SHOW_BUTTON: &str = "show_button";

/// The tools, in the form an MCP `tools/list` gives them.
pub fn specs() -> Vec<Spec> {
    let nothing = || json!({"type": "object", "properties": {}, "additionalProperties": false});
    let buttons: Vec<&str> = Button::ALL.iter().map(|(name, _)| *name).collect();
    vec![
        Spec {
            name: RUN_CHECKS,
            description: "Checks what keeps this project's agents from starting, and changes nothing. Each check has a code; ok means it found nothing wrong. What only a real start can check is listed under only_a_start_checks.",
            input: nothing(),
        },
        Spec {
            name: READ_STATE,
            description: "Reads how the agents were last left, what holds their lock, the versions, and the free disk space.",
            input: nothing(),
        },
        Spec {
            name: READ_FILES,
            description: "Says of each file the agents need whether it exists, its kind, whether this user owns it, its permissions and its size. Never what is in it.",
            input: nothing(),
        },
        Spec {
            name: START_AGENTS,
            description: "Asks the person, in Yoke's own window, whether to start the agents again with the conversations they had. If they say yes, starts them or changes nothing, and answers with a code.",
            input: nothing(),
        },
        Spec {
            name: RESTORE_PERMISSIONS,
            description: "Asks the person, in Yoke's own window, whether to let only this user open the folder that holds these agents. Changes the permissions of that one folder and of nothing in it.",
            input: nothing(),
        },
        Spec {
            name: SHOW_BUTTON,
            description: "Shows the person one of Yoke's own buttons. Only they can press it, and you aren't told whether they did: run the checks again.",
            input: json!({
                "type": "object",
                "properties": {"button": {"type": "string", "enum": buttons}},
                "required": ["button"],
                "additionalProperties": false,
            }),
        },
    ]
}

/// One session's tools, bound to one project's agents on this Mac.
pub struct Tools {
    b: Arc<KitchenBridge>,
    stop: Arc<Stop>,
    repairs: Arc<Repairs>,
    session: String,
    project: String,
    /// The project's folder and its kitchen's id as the session began.
    folder: String,
    kitchen: String,
    /// Kitchen's folder for them.
    home: PathBuf,
    claude: fn() -> Program,
    ended: AtomicBool,
}

/// Claude Code on this Mac.
enum Program {
    Missing,
    /// Its version, when it says.
    Here(Option<String>),
}

fn claude_here() -> Program {
    let path = std::env::var("PATH").unwrap_or_default();
    let found = crate::setup::claude().or_else(|| crate::account_signin::resolve("claude", &path));
    found.map_or(Program::Missing, |exe| {
        Program::Here(crate::accounts::claude_version_of(&exe))
    })
}

/// Why a call was turned down, by its code.
type Refusal = &'static str;

/// The agents aren't the ones the session was opened for any more.
const OTHER_AGENTS: Refusal = "other_agents";
/// The person said no, or the session or everything was stopped first.
const NOT_ALLOWED: Refusal = "not_allowed";
const STOPPED: Refusal = "stopped";
const ENDED: Refusal = "session_ended";
const BAD_ARGUMENTS: Refusal = "bad_arguments";

impl Tools {
    /// The tools for project `id`, whose agents must be on this Mac and be the ones Yoke recorded.
    pub fn open(
        b: Arc<KitchenBridge>,
        stop: Arc<Stop>,
        repairs: Arc<Repairs>,
        id: &str,
    ) -> Result<Tools, Refusal> {
        let root = crate::account_launch::kitchen_root();
        Tools::open_in(&root, b, stop, repairs, id, claude_here)
    }

    fn open_in(
        root: &Path,
        b: Arc<KitchenBridge>,
        stop: Arc<Stop>,
        repairs: Arc<Repairs>,
        id: &str,
        claude: fn() -> Program,
    ) -> Result<Tools, Refusal> {
        let project = b.store().get_project(id).map_err(|_| OTHER_AGENTS)?;
        if project.kitchen.host != LOCAL {
            return Err("other_mac");
        }
        let kitchen = agents_start::bound(&b, &project).map_err(|e| start_code(&e))?;
        // It names a folder below.
        let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
        if kitchen.is_empty() || !kitchen.chars().all(plain) {
            return Err(OTHER_AGENTS);
        }
        let tools = Tools {
            home: root.join("kitchens").join(&kitchen),
            session: crate::store::new_id(),
            project: project.id,
            folder: project.folder,
            ended: AtomicBool::new(false),
            kitchen,
            b,
            stop,
            repairs,
            claude,
        };
        tools.not_a_link()?;
        Ok(tools)
    }

    /// End the session: every later call is refused, and whatever waits for a press goes away.
    pub fn close(&self) {
        self.ended.store(true, Ordering::SeqCst);
        self.repairs.forget(&self.session);
    }

    /// Run tool `name` for the session, and answer it. Blocks while the person decides.
    pub fn call(&self, name: &str, arguments: &Value) -> Value {
        let answer = match name {
            RUN_CHECKS => none(arguments).and_then(|()| self.run_checks()),
            READ_STATE => none(arguments).and_then(|()| self.read_state()),
            READ_FILES => none(arguments).and_then(|()| self.read_files()),
            START_AGENTS => none(arguments).and_then(|()| self.start_agents()),
            RESTORE_PERMISSIONS => none(arguments).and_then(|()| self.restore_permissions()),
            SHOW_BUTTON => self.show_button(arguments),
            _ => Err("unknown_tool"),
        };
        answer.unwrap_or_else(|code| json!({ "code": code }))
    }

    /// Refuses once the session is over, or its project's agents are others than it was opened for.
    fn still_ours(&self) -> Result<(), Refusal> {
        if self.ended.load(Ordering::SeqCst) {
            return Err(ENDED);
        }
        let project = (self.b.store().get_project(&self.project)).map_err(|_| OTHER_AGENTS)?;
        if project.kitchen.host != LOCAL || project.folder != self.folder {
            return Err(OTHER_AGENTS);
        }
        match agents_start::bound(&self.b, &project) {
            Ok(id) if id == self.kitchen => self.not_a_link(),
            Ok(_) => Err(OTHER_AGENTS),
            Err(e) => Err(start_code(&e)),
        }
    }

    /// A link in the place of the agents' folder leads somewhere else.
    fn not_a_link(&self) -> Result<(), Refusal> {
        match std::fs::symlink_metadata(&self.home) {
            Ok(m) if m.is_symlink() => Err(OTHER_AGENTS),
            _ => Ok(()),
        }
    }

    /// What `kitchen ls` says of these agents and of this Mac's Kitchen.
    fn listed(&self) -> (Value, Value) {
        let printed = self.b.kitchen_call(LOCAL, "", &["ls"]).unwrap_or_default();
        let ls: Value = serde_json::from_str(&printed).unwrap_or_default();
        let mut listed = ls["kitchens"].as_array().into_iter().flatten();
        let ours = listed.find(|k| k["id"] == self.kitchen.as_str());
        (ours.cloned().unwrap_or_default(), ls)
    }

    fn run_checks(&self) -> Result<Value, Refusal> {
        self.still_ours()?;
        let (kitchen, ls) = self.listed();
        let holds = kitchen["delivery"]["holds"].as_array();
        let newest = ls["formats"]["state"].as_u64();
        let found = |here: Option<bool>, wrong| match here {
            Some(true) => "ok",
            Some(false) => wrong,
            None => "unknown",
        };
        let saved = kitchen["state_format"].as_u64();
        let steps = [
            (
                "hold",
                match holds {
                    _ if self.stop.is_stopped() => STOPPED,
                    Some(held) => found(Some(held.is_empty()), STOPPED),
                    None => "unknown",
                },
            ),
            (
                "disk",
                found(
                    agents_start::free_kib(&self.b, LOCAL)
                        .map(|free| free >= agents_start::MIN_FREE_KIB),
                    "disk_full",
                ),
            ),
            (
                "versions",
                match agents_start::can_bring_back(&self.b, LOCAL) {
                    Ok(true) => found(
                        saved.zip(newest).map(|(saved, newest)| saved <= newest),
                        "version_unsupported",
                    ),
                    Ok(false) => "kitchen_too_old",
                    Err(_) => "unknown",
                },
            ),
            (
                "folder",
                found(Some(Path::new(&self.folder).is_dir()), "folder_missing"),
            ),
            ("permissions", self.permissions()),
            (
                "conversation",
                found(kitchen["resumable"].as_bool(), "conversation_missing"),
            ),
            (
                "program",
                match (self.claude)() {
                    Program::Missing => "runtime_missing",
                    Program::Here(Some(_)) => "ok",
                    Program::Here(None) => "unknown",
                },
            ),
            (
                "agents",
                match agents_start::progress(&self.b, &self.project) {
                    Ok(Progress::Ended) => "not_running",
                    Ok(Progress::Starting) => "starting",
                    Ok(Progress::Up { .. }) => "already_running",
                    Ok(Progress::Waiting { code }) => known(&code),
                    Err(_) => "unknown",
                },
            ),
        ];
        let steps: Vec<Value> = (steps.iter())
            .map(|(name, code)| json!({"name": name, "code": code}))
            .collect();
        Ok(json!({
            "checks": steps,
            "only_a_start_checks": ["sign_in", "account", "agents_left_running"],
        }))
    }

    fn read_state(&self) -> Result<Value, Refusal> {
        self.still_ours()?;
        let (kitchen, ls) = self.listed();
        let lifecycle = match kitchen["lifecycle"].as_str() {
            Some("running") => "running",
            Some("suspended") => "suspended",
            Some("closed") => "closed",
            _ => "unknown",
        };
        let claude = match (self.claude)() {
            Program::Here(version) => version.filter(|v| numeric(v)),
            Program::Missing => None,
        };
        // Kitchen's own process holds the lock for as long as it serves these agents.
        let held_by = match (
            kitchen["running"].as_bool(),
            kitchen["supervisor"]["alive"].as_bool(),
        ) {
            _ if self.starting() => "yoke_starting_them",
            (Some(false), _) => "nobody",
            (Some(true), Some(true)) => "these_agents",
            (Some(true), _) => "something_else",
            (None, _) => "unknown",
        };
        Ok(json!({
            "last_left": lifecycle,
            "lock_held_by": held_by,
            "versions": {
                "yoke": env!("CARGO_PKG_VERSION"),
                "claude": claude,
                "saved_format": kitchen["state_format"].as_u64(),
                "newest_format_read": ls["formats"]["state"].as_u64(),
            },
            "free_disk_kib": agents_start::free_kib(&self.b, LOCAL),
        }))
    }

    /// Whether Yoke is starting these agents now.
    fn starting(&self) -> bool {
        let project = self.b.store().get_project(&self.project);
        project.is_ok_and(|p| agents_start::under_way(&self.b, &p.kitchen))
    }

    fn read_files(&self) -> Result<Value, Refusal> {
        self.still_ours()?;
        let mut files = vec![
            look("the project's folder", Path::new(&self.folder)),
            look("the agents' folder", &self.home),
        ];
        files.extend(NEEDED.iter().map(|name| look(name, &self.home.join(name))));
        Ok(json!({ "files": files }))
    }

    /// How the agents' folder stands, by its permissions and owner.
    fn permissions(&self) -> &'static str {
        match std::fs::symlink_metadata(&self.home) {
            Ok(m) if !m.is_dir() => "not_a_folder",
            Ok(m) if !mine(&m) => "not_yours",
            Ok(m) if mode(&m) == OWNER_ONLY => "ok",
            Ok(_) => "permissions_changed",
            Err(e) if e.kind() == ErrorKind::NotFound => "missing",
            Err(_) => "unknown",
        }
    }

    /// Ask the person for `wanted`; `Ok` once they pressed yes and the agents are still the same.
    fn allowed(&self, wanted: Wanted) -> Result<(), Refusal> {
        let unstopped = self.stop.unstopped_since();
        if !unstopped() {
            return Err(STOPPED);
        }
        let over = || self.ended.load(Ordering::SeqCst) || !unstopped();
        let id = (self.repairs.put(&self.session, &self.project, wanted)).ok_or("already_asked")?;
        let yes = self.repairs.wait(&id, &over);
        let still_ours = self.still_ours();
        // Last, since listing the kitchens can take a while.
        if !unstopped() {
            return Err(STOPPED);
        }
        still_ours?;
        yes.then_some(()).ok_or(NOT_ALLOWED)
    }

    fn start_agents(&self) -> Result<Value, Refusal> {
        self.still_ours()?;
        // Only agents that are down, or can't be asked, need a start.
        match agents_start::progress(&self.b, &self.project) {
            Ok(Progress::Up { .. }) => return Err("already_running"),
            Ok(Progress::Starting) => return Err("starting"),
            _ if self.starting() => return Err("starting"),
            Ok(Progress::Waiting { code }) => return Err(known(&code)),
            Ok(Progress::Ended) | Err(_) => {}
        }
        self.allowed(Wanted::Start)?;
        let started = agents_start::press_only(&self.b, &self.stop, &self.project, &self.kitchen);
        Ok(json!({ "code": start_code(&started) }))
    }

    fn restore_permissions(&self) -> Result<Value, Refusal> {
        self.still_ours()?;
        match self.permissions() {
            "ok" => return Ok(json!({"code": "already"})),
            "permissions_changed" => {}
            other => return Err(other),
        }
        let before = std::fs::symlink_metadata(&self.home).map_or(0, |m| mode(&m));
        self.allowed(Wanted::Permissions)?;
        if self.permissions() != "permissions_changed" {
            return Err(OTHER_AGENTS);
        }
        let path =
            std::ffi::CString::new(self.home.as_os_str().as_bytes()).map_err(|_| "failed")?;
        // SAFETY: `path` is a NUL-terminated string that outlives the call. A link that took the
        // folder's place since is not followed.
        let done = unsafe {
            libc::fchmodat(
                libc::AT_FDCWD,
                path.as_ptr(),
                OWNER_ONLY as libc::mode_t,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if done != 0 || self.permissions() != "ok" {
            return Err("failed");
        }
        agents_start::log(
            &self.b,
            &self.project,
            "agent_folder_permissions",
            &format!("Let only this Mac's user open the folder that holds this project's agents, as Fix with Claude asked (its permissions were {before:04o}, and are {OWNER_ONLY:04o})"),
        );
        Ok(json!({"code": "restored"}))
    }

    fn show_button(&self, arguments: &Value) -> Result<Value, Refusal> {
        let given = arguments.as_object().ok_or(BAD_ARGUMENTS)?;
        let name = given.get("button").and_then(Value::as_str);
        let button = (Button::ALL.iter()).find(|(n, _)| Some(*n) == name && given.len() == 1);
        let (_, button) = button.ok_or(BAD_ARGUMENTS)?;
        self.still_ours()?;
        let unstopped = self.stop.unstopped_since();
        if !unstopped() {
            return Err(STOPPED);
        }
        let wanted = Wanted::Button { button: *button };
        self.repairs.put(&self.session, &self.project, wanted);
        // One that ended meanwhile took its buttons away before this one was up.
        if self.ended.load(Ordering::SeqCst) {
            self.close();
            return Err(ENDED);
        }
        // So did a Stop.
        if !unstopped() {
            self.repairs.drop_buttons();
            return Err(STOPPED);
        }
        Ok(json!({"code": "shown"}))
    }
}

impl Drop for Tools {
    fn drop(&mut self) {
        self.close();
    }
}

/// The arguments of a tool that takes none.
fn none(arguments: &Value) -> Result<(), Refusal> {
    let empty = arguments.is_null() || arguments.as_object().is_some_and(|a| a.is_empty());
    empty.then_some(()).ok_or(BAD_ARGUMENTS)
}

/// A start's answer as a code alone.
fn start_code(started: &Started) -> &'static str {
    match started {
        Started::Up { .. } => "started",
        Started::Busy { .. } => "busy",
        Started::Refused { code, .. } => known(code),
        Started::Mismatch { .. } => OTHER_AGENTS,
        Started::Unsupported => "kitchen_too_old",
        Started::Stopped => STOPPED,
        Started::Unreachable { .. } => "unreachable",
        Started::Unknown { .. } => "unknown",
        Started::Failed { .. } => "failed",
    }
}

fn known(code: &str) -> &'static str {
    let known = START_CODES.iter().find(|c| **c == code);
    known.copied().unwrap_or("unexpected")
}

/// Whether `version` is digits and dots alone: a program's banner can say anything.
fn numeric(version: &str) -> bool {
    version.len() <= 24 && version.bytes().all(|c| c.is_ascii_digit() || c == b'.')
}

fn mode(m: &Metadata) -> u32 {
    m.permissions().mode() & 0o7777
}

fn mine(m: &Metadata) -> bool {
    // SAFETY: `geteuid` only reads this process's own id.
    m.uid() == unsafe { libc::geteuid() }
}

/// What can be seen of `path` from outside, under the name `called`.
fn look(called: &str, path: &Path) -> Value {
    match std::fs::symlink_metadata(path) {
        Ok(m) => json!({
            "name": called,
            "exists": true,
            "kind": if m.is_symlink() { "link" } else if m.is_dir() { "folder" } else if m.is_file() { "file" } else { "other" },
            "yours": mine(&m),
            "permissions": format!("{:04o}", mode(&m)),
            "size": m.len(),
        }),
        Err(e) if e.kind() == ErrorKind::NotFound => json!({"name": called, "exists": false}),
        Err(_) => json!({"name": called, "exists": "unknown"}),
    }
}

#[cfg(test)]
#[path = "repair_tools_tests.rs"]
mod tests;
