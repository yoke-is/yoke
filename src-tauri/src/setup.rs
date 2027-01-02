//! Host setup: what a fresh Mac needs before it can host, checked and
//! installed one step at a time. bd and Claude Code go into `~/.local/bin` from
//! their own releases; kitchen goes into Yoke's own folder ([`install_kitchen`]);
//! tmux comes from the app bundle.

use crate::bridge::{KitchenBridge, KitchenInfo, Result as BResult};
use crate::kitchen_builds;
use crate::store::{self, KitchenRef, Project, LOCAL};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The kitchen this Yoke is tested with, and the only one it installs: never the newest that day.
/// To move it, change the version and both checksums to those in that release's `SHA256SUMS`, and
/// put that file and its signature in `tests/fixtures`, where a test checks them against each other.
pub(crate) const KITCHEN_VERSION: &str = "0.1.0-39";
/// The commands that build's `kitchen ls` says it has, under `operations`. Raise it with the version:
/// the tests bring agents back with these alone.
#[cfg(test)]
pub(crate) const KITCHEN_OPERATIONS: &[&str] = &[];
const KITCHEN_SHA256: [(&str, &str); 2] = [
    (
        "kitchen-darwin-arm64",
        "451c20a24bf29af48674ea1ff469634a2cda60feb6c415ac2caa22014cf4b452",
    ),
    (
        "kitchen-darwin-x86_64",
        "5172c147228d7bdbb6ac12282d84fbfba9ef6054c249a1b8245c4c499d0167c5",
    ),
];
const KITCHEN_RELEASES: &str = "https://github.com/plow-pbc/kitchen/releases/download/v";
/// The bd setup installs: the one CI runs the read-only bd copy's tests against. A newer bd can
/// change what that copy depends on (bd 1.4 refuses writes and keys comments differently from
/// 1.2), so move it only with CI's.
pub(crate) const BD_VERSION: &str = "1.4.0";
const BD_RELEASES: &str = "https://github.com/gastownhall/beads/releases/download/v";
const CLAUDE_INSTALLER: &str = "curl -fsSL https://claude.ai/install.sh | bash";
/// Where claude and tmux are looked for after kitchen's own folder.
const TOOL_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Step {
    pub id: &'static str,
    pub done: bool,
    /// Where the tool is, or what is missing.
    pub detail: String,
}

pub(crate) fn bin_dir() -> PathBuf {
    store::home().join(".local/bin")
}

fn found(p: PathBuf) -> Option<PathBuf> {
    p.is_file().then_some(p)
}

/// The `claude` Add agent's check last found on the login shell's PATH, for an install
/// outside [`TOOL_DIRS`] (npm's global prefix, mise, asdf, volta, bun).
static FOUND_CLAUDE: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

/// Keep `path` for the sign-in step when it is an absolute path to a file named `claude`.
pub fn remember_claude(path: &Path) {
    if let Some(p) = claude_path(path) {
        *FOUND_CLAUDE.lock().unwrap_or_else(|e| e.into_inner()) = Some(p);
    }
}

fn claude_path(path: &Path) -> Option<PathBuf> {
    (path.is_absolute() && path.file_name() == Some("claude".as_ref()) && path.is_file())
        .then(|| path.to_path_buf())
}

/// This Mac's `claude`, wherever setup puts or finds it.
pub(crate) fn claude() -> Option<PathBuf> {
    let kept = FOUND_CLAUDE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    claude_in(&bin_dir(), TOOL_DIRS, kept)
}

fn claude_in(bin: &Path, dirs: &[&str], kept: Option<PathBuf>) -> Option<PathBuf> {
    found(bin.join("claude"))
        .or_else(|| dirs.iter().find_map(|d| found(Path::new(d).join("claude"))))
        .or_else(|| kept.and_then(found))
}

fn tmux() -> Option<PathBuf> {
    found(bin_dir().join("tmux")).or_else(|| {
        TOOL_DIRS
            .iter()
            .find_map(|d| found(Path::new(d).join("tmux")))
    })
}

/// Whether this Mac has Claude Code and tmux, which a project's lead agent runs in.
pub(crate) fn runtime_here() -> bool {
    claude().is_some() && tmux().is_some()
}

/// The tmux inside Yoke.app, beside the app's own binary.
pub(crate) fn bundled_tmux() -> Option<PathBuf> {
    found(std::env::current_exe().ok()?.parent()?.join("tmux"))
}

/// Run `program` with the folders of `tools` and the system's on PATH.
fn run(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    tools: &[String],
    timeout: Duration,
) -> Result<crate::exec::Output, String> {
    try_run(program, args, cwd, tools, timeout).map_err(|e| format!("{}: {e}", program.display()))
}

fn try_run(
    program: &Path,
    args: &[&str],
    cwd: &Path,
    tools: &[String],
    timeout: Duration,
) -> Result<crate::exec::Output, crate::exec::ExecError> {
    let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    let path = crate::exec::path_for(&tools.iter().map(String::as_str).collect::<Vec<_>>());
    let program = program.display().to_string();
    crate::exec::run(crate::exec::Spec {
        program: &program,
        args: &args,
        cwd,
        path: &path,
        stdin: None,
        timeout,
    })
}

/// Every tool a kitchen's agents use, wherever each was found: its supervisor keeps this PATH.
fn kitchen_tools(found: &crate::store::ToolPaths, claude: &Path, tmux: &Path) -> Vec<String> {
    let mut all: Vec<String> = ["kitchen", "bd", "plow", "ssh"]
        .iter()
        .filter_map(|t| found.get(t).map(str::to_string))
        .collect();
    all.extend([claude, tmux].map(|p| p.display().to_string()));
    all
}

/// Signed in, not, or the check itself failed.
fn signed_in(claude: &Path) -> Result<bool, String> {
    let out = run(
        claude,
        &["auth", "status", "--json"],
        Path::new("/"),
        &[claude.display().to_string()],
        Duration::from_secs(20),
    )?;
    let v: serde_json::Value = serde_json::from_str(&out.stdout)
        .map_err(|_| format!("claude auth status: {}", out.stderr.trim()))?;
    Ok(v["loggedIn"] == true)
}

/// Every step, in order, with whether it is done.
pub fn status(b: &KitchenBridge) -> Vec<Step> {
    let tool = |t| b.tool(LOCAL, t).ok();
    let step = |id, path: Option<String>, missing: &str| Step {
        id,
        done: path.is_some(),
        detail: path.unwrap_or_else(|| missing.into()),
    };
    let claude = claude();
    let show = |p: Option<PathBuf>| p.map(|p| p.display().to_string());
    vec![
        step("kitchen", tool("kitchen"), "not installed"),
        step("bd", tool("bd"), "not installed"),
        step("claude", show(claude.clone()), "not installed"),
        step(
            "tmux",
            show(tmux()),
            if bundled_tmux().is_some() {
                "not installed: Yoke has one to use"
            } else {
                "not installed: this build has none, so install it with Homebrew (brew install tmux)"
            },
        ),
        match claude.as_deref().map(signed_in) {
            Some(Ok(true)) => Step {
                id: "sign_in",
                done: true,
                detail: "signed in".into(),
            },
            Some(Err(e)) => Step {
                id: "sign_in",
                done: false,
                detail: format!("couldn't check: {e}"),
            },
            _ => Step {
                id: "sign_in",
                done: false,
                detail: "sign in to Claude, then come back".into(),
            },
        },
    ]
}

/// Install or start one step. The tools land in `~/.local/bin`, kitchen in Yoke's own folder.
pub fn install(b: &KitchenBridge, id: &str) -> Result<(), String> {
    std::fs::create_dir_all(bin_dir()).map_err(|e| e.to_string())?;
    match id {
        "kitchen" => {
            let path = install_kitchen(&store::home().join(".yoke"))?;
            b.set_tool("kitchen", Some(&path))
                .map_err(|e| e.to_string())?;
        }
        "bd" => {
            let path = install_bd(&bin_dir())?;
            b.set_tool("bd", Some(&path)).map_err(|e| e.to_string())?;
        }
        "claude" => {
            let args = ["-c".to_string(), CLAUDE_INSTALLER.to_string()];
            let spec = crate::exec::Spec {
                program: "/bin/bash",
                args: &args,
                cwd: &store::home(),
                path: &crate::exec::path_for(&[]),
                stdin: None,
                timeout: Duration::from_secs(900),
            };
            let out =
                crate::exec::run(spec).map_err(|e| format!("Claude Code's installer: {e}"))?;
            if !out.success() || claude().is_none() {
                return Err(format!(
                    "Claude Code's installer failed: {}",
                    out.stderr.trim()
                ));
            }
        }
        "tmux" => {
            let from = bundled_tmux().ok_or(
                "this build has no bundled tmux: install it with Homebrew (brew install tmux)",
            )?;
            // A copy: the app may run from its disk image or a translocated path, which go away.
            place(
                &bin_dir(),
                "tmux",
                &std::fs::read(from).map_err(|e| e.to_string())?,
            )?;
        }
        "sign_in" => {
            let claude = claude().ok_or("install Claude Code first")?;
            // Claude's sign-in runs in a terminal; Terminal opens a .command file without asking.
            let script = store::home().join(".yoke/claude-sign-in.command");
            std::fs::create_dir_all(script.parent().unwrap()).map_err(|e| e.to_string())?;
            let body = format!(
                "#!/bin/sh\n{} auth login\necho\necho 'Signed in? Go back to Yoke.'\n",
                crate::quote::sh_quote(&claude.display().to_string())
            );
            std::fs::write(&script, body).map_err(|e| e.to_string())?;
            std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o700))
                .map_err(|e| e.to_string())?;
            std::process::Command::new("/usr/bin/open")
                .arg(&script)
                .status()
                .map_err(|e| e.to_string())?;
        }
        other => return Err(format!("no setup step {other}")),
    }
    Ok(())
}

/// Start the sous in `folder` and add it as a project named after the folder.
pub fn open(b: &KitchenBridge, folder: &str) -> BResult<Project> {
    open_named(b, folder, "")
}

/// Add the project in `folder` with its own kitchen: the one already running there, or
/// a new one. Never a kitchen in another folder, so each project gets its own sous.
/// A folder without beads gets them. `name` blank: the folder's name.
pub fn open_named(b: &KitchenBridge, folder: &str, name: &str) -> BResult<Project> {
    open_named_on(b, LOCAL, folder, name)
}

pub fn open_named_on(b: &KitchenBridge, host: &str, folder: &str, name: &str) -> BResult<Project> {
    open_with_storage(b, host, folder, name, Default::default())
}

/// The folder a new project is added in. One picked by the person is used as it is. A project
/// named on this Mac with no folder gets a new folder under `~/Projects` (made if missing),
/// named after it with letters, digits, `.`, `_` and `-` kept and spaces as `-`; a name already
/// taken there, by a folder or a file, gets `-2`, `-3`, …, so an existing folder is never reused.
/// The second value is the folder made here, for the caller to take away again (while still
/// empty) when the add fails. Another Mac's project still needs its folder named.
pub(crate) fn folder_for_new(
    home: &Path,
    host: &str,
    folder: &str,
    name: &str,
) -> BResult<(String, Option<PathBuf>)> {
    let folder = folder.trim();
    if !folder.is_empty() {
        return Ok((folder.to_string(), None));
    }
    if host != LOCAL {
        return Err(crate::bridge::BridgeError::Invalid(
            "Name the project's folder on that Mac.".into(),
        ));
    }
    let base: String = name
        .trim()
        .chars()
        .filter_map(|c| match c {
            c if c.is_whitespace() => Some('-'),
            c if c.is_alphanumeric() || matches!(c, '.' | '_' | '-') => Some(c),
            _ => None,
        })
        .collect();
    // Well short of the 255-byte limit on a folder's name, with room for a -N; cut on a char.
    let mut base = base.trim_start_matches('.').to_string();
    while base.len() > 200 {
        base.pop();
    }
    let base = if base.is_empty() {
        "Project".to_string()
    } else {
        base
    };
    let parent = home.join("Projects");
    let failed = |e: std::io::Error| {
        eprintln!("yoke: making a project folder in {}: {e}", parent.display());
        crate::bridge::BridgeError::Failed(
            "Couldn't make a folder for it in ~/Projects. Use an existing folder instead.".into(),
        )
    };
    std::fs::create_dir_all(&parent).map_err(failed)?;
    for n in 1..=1000 {
        let dir = match n {
            1 => parent.join(&base),
            n => parent.join(format!("{base}-{n}")),
        };
        match std::fs::create_dir(&dir) {
            Ok(()) => return Ok((dir.to_string_lossy().into_owned(), Some(dir))),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(failed(e)),
        }
    }
    Err(crate::bridge::BridgeError::Failed(format!(
        "Every folder name for {base} in ~/Projects is taken. Use an existing folder instead."
    )))
}

pub(crate) fn open_with_storage(
    b: &KitchenBridge,
    host: &str,
    folder: &str,
    name: &str,
    storage: crate::storage::Setup,
) -> BResult<Project> {
    open_in(b, host, folder, name, storage, None, true)
}

/// Add project from its form: in the folder picked, or in a new one under `home`'s `~/Projects`
/// when none is (`folder_for_new`). `without_agents`, or on a Mac that can't run any, no swarm
/// starts for it: its people use it, and `team::give_own_team` starts one when asked.
pub(crate) fn add_project(
    b: &KitchenBridge,
    home: &Path,
    host: &str,
    folder: &str,
    name: &str,
    storage: crate::storage::Setup,
    without_agents: bool,
) -> BResult<Project> {
    if folder.trim().is_empty() {
        // Before a folder is made for it.
        crate::preamble::refuse_help(name)?;
    }
    let (folder, made) = folder_for_new(home, host, folder, name)?;
    let agents = host != LOCAL || !(without_agents || b.cant_run_agents());
    open_in(b, host, &folder, name, storage, made.as_deref(), agents)
}

/// `made`: a folder made just now for this add, taken away again (while still empty) only when
/// its swarm couldn't start, since a later failure leaves that swarm running in it. Without
/// `agents`, a swarm already running in the folder is still used.
fn open_in(
    b: &KitchenBridge,
    host: &str,
    folder: &str,
    name: &str,
    storage: crate::storage::Setup,
    made: Option<&Path>,
    agents: bool,
) -> BResult<Project> {
    let _guard = b.swarm_lock();
    if !folder.starts_with('/') {
        return Err(crate::bridge::BridgeError::Invalid(
            "the project's folder must be an absolute path".into(),
        ));
    }
    let shown = |folder: &str| match name.trim() {
        "" => Path::new(folder)
            .file_name()
            .map_or("Project".into(), |n| n.to_string_lossy().to_string()),
        n => n.to_string(),
    };
    // Before a swarm starts for it. A folder that already has a project opens that one, whatever
    // it is called.
    if let Err(e) = crate::preamble::refuse_help(&shown(folder)) {
        let projects = b.store().load_projects()?.unwrap_or_default();
        if !(projects.iter())
            .any(|p| p.kitchen.host == host && same_project_folder(host, &p.folder, folder))
        {
            return Err(e.into());
        }
    }
    // One made here without agents is given its swarm below, once its storage is known to match.
    let bare = host == LOCAL
        && (b.store().load_projects()?.unwrap_or_default().iter())
            .any(|p| p.without_agents() && same_project_folder(host, &p.folder, folder));
    let started = if bare {
        Ok(None)
    } else if agents
        || kitchen_in(&b.list_kitchens(host).unwrap_or_default(), folder, true).is_some()
    {
        ensure_kitchen_on(b, host, folder).map(Some)
    } else {
        b.no_guest()?;
        if !Path::new(folder).is_dir() {
            return Err(crate::bridge::BridgeError::Invalid(
                "Choose an existing folder on this Mac.".into(),
            ));
        }
        Ok(None)
    };
    let kitchen = match started {
        Ok(kitchen) => kitchen,
        Err(e) => {
            eprintln!("yoke: preparing project swarm: {e}");
            let slow = e.to_string().contains(crate::bridge::MAY_STILL_FINISH);
            if let Some(dir) = made {
                if slow {
                    // That swarm may be running in the folder, and another add would make a new one.
                    return Err(crate::bridge::BridgeError::Refused(format!(
                        "This project's swarm took too long to confirm and {} in {}. To try again, choose that folder under Use an existing folder.",
                        crate::bridge::MAY_STILL_FINISH,
                        dir.display()
                    )));
                }
                let _ = std::fs::remove_dir(dir);
            } else if slow {
                // No project was made, so its status can't be checked. Adding the folder again
                // attaches the swarm if it came up.
                return Err(crate::bridge::BridgeError::Refused(format!(
                    "This project's swarm took too long to confirm and {}. Wait a minute, then choose this folder again.",
                    crate::bridge::MAY_STILL_FINISH
                )));
            }
            if matches!(e, crate::bridge::BridgeError::Refused(_)) {
                return Err(e);
            }
            return Err(crate::bridge::BridgeError::Failed(
                "Could not prepare this project's swarm. Check its folder and setup, then retry."
                    .into(),
            ));
        }
    };
    let folder = match &kitchen {
        Some(k) if host != LOCAL => k.cwd.as_deref().unwrap_or(folder),
        _ => folder,
    };
    // An earlier add of this folder is idempotent; stale shared routing is not a folder identity.
    let projects = b.store().load_projects()?.unwrap_or_default();
    if let Some(p) = projects
        .into_iter()
        .find(|p| p.kitchen.host == host && same_project_folder(host, &p.folder, folder))
    {
        // Matching provider names don't mean the same database, team or folder.
        let existing = b.store().storage(&p.id)?;
        if existing.remote() || existing != storage.plan {
            return Err(crate::bridge::BridgeError::Refused(
                "This folder already has a project. Its storage is unchanged.".into(),
            ));
        }
        if agents && p.without_agents() {
            crate::team::give_own_swarm(b, &p.id)?;
            return Ok(b.store().get_project(&p.id)?);
        }
        return Ok(p);
    }
    let name = shown(folder);
    let id = store::new_id();
    let route = match &kitchen {
        Some(k) => attached_route(b, host, k)?,
        None => KitchenRef::no_swarm(&id),
    };
    storage.prepare(b.store().dir(), &id)?;
    let p = b
        .store()
        .add_with_storage(id.clone(), &name, folder, route, storage.plan)
        .inspect_err(|_| {
            if storage.plan.remote() {
                crate::storage::disconnect(&id);
            }
        })?;
    // Keep improving starts on for a new project whose tasks are in Beads, the tracker its
    // improver schedule reads; the person turns it off in Settings. Not being able to save it
    // leaves the project added with it off.
    let p = if storage.plan.tasks == crate::storage::Tasks::Beads {
        b.store().set_improving(&p.id, true).unwrap_or_else(|e| {
            eprintln!("yoke: turning Keep improving on for {}: {e}", p.name);
            p
        })
    } else {
        p
    };
    let beads = ensure_beads(b, &p);
    // The add counts only once it is logged, so it can be undone. Without its log the
    // project is forgotten again; the kitchen started for it and its beads stay.
    if let Err(e) = crate::team::log(
        b,
        &p.id,
        crate::store::ActionKind::Added,
        format!(
            "Added {} {} in {}{}.{}",
            p.name,
            match kitchen {
                Some(_) => "with its own swarm",
                None => "without agents",
            },
            folder,
            beads.words(),
            storage.plan.summary()
        ),
        None,
        p.kitchen.clone(),
    ) {
        eprintln!("yoke: logging the add of {}: {e}", p.name);
        if let Err(r) = crate::project_forget::remove_unasked(b, &p.id) {
            eprintln!("yoke: forgetting {} after its log failed: {r}", p.name);
        }
        return Err(crate::bridge::BridgeError::Invalid(format!(
            "{} wasn't added: Yoke couldn't record the add, so it couldn't be undone. Try again.",
            p.name
        )));
    }
    // After the add's own entry, so its Undo is the one shown first.
    crate::codex_hooks::clean(b, &p);
    Ok(p)
}

/// What setting up a project's beads came to.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Beads {
    Had,
    SetUp,
    Failed,
    /// The folder couldn't be checked, so nothing is claimed.
    Unknown,
}

impl Beads {
    /// The words a summary adds, after the folder.
    pub fn words(self) -> &'static str {
        match self {
            Beads::Had => "",
            Beads::SetUp => ", and set up beads there",
            Beads::Failed => "; beads couldn't be set up there yet, so its board offers it",
            Beads::Unknown => "",
        }
    }
}

/// Beads for a project whose folder has none. Best effort: the project is there either
/// way, and its board offers the same step while beads are missing.
pub fn ensure_beads(b: &KitchenBridge, p: &Project) -> Beads {
    if !b
        .store()
        .storage(&p.id)
        .is_ok_and(|plan| plan.needs_beads())
    {
        return Beads::Unknown;
    }
    let had = b.has_beads(p);
    // bd_init does nothing for a folder whose beads are set up, and finishes a half-done one.
    if let Err(e) = b.bd_init(p) {
        eprintln!("yoke: setting up beads for {}: {e}", p.name);
    }
    match (had, b.has_beads(p)) {
        (Ok(true), _) => Beads::Had,
        (Ok(false), Ok(true)) => Beads::SetUp,
        (Ok(false), Ok(false)) => Beads::Failed,
        _ => Beads::Unknown,
    }
}

/// Edit metadata without routing a project back through another swarm.
pub fn edit_project(
    b: &KitchenBridge,
    id: &str,
    name: &str,
    subtitle: Option<&str>,
    folder: Option<&str>,
) -> BResult<Project> {
    let _guard = b.swarm_lock();
    if folder.is_some_and(|f| f.trim().is_empty()) && !b.store().get_project(id)?.folder.is_empty()
    {
        return Err(crate::bridge::BridgeError::Invalid(
            "Pick the project's folder.".into(),
        ));
    }
    let before = b.store().get_project(id)?;
    if let Some(folder) = folder.filter(|f| f.trim() != before.folder) {
        if !folder.trim().starts_with('/') {
            return Err(crate::bridge::BridgeError::Invalid(
                "The project folder must be an absolute path.".into(),
            ));
        }
        let all = b.store().load_projects()?.unwrap_or_default();
        if all.iter().any(|p| {
            p.id != id
                && p.kitchen.host == before.kitchen.host
                && same_project_folder(&before.kitchen.host, &p.folder, folder.trim())
        }) {
            return Err(crate::bridge::BridgeError::Invalid("Another project already uses that folder. Choose a separate folder for this swarm.".into()));
        }
    }
    let mut moved = false;
    let project = b.store().modify_project(id, |p| {
        p.name = name.trim().into();
        if let Some(subtitle) = subtitle {
            p.subtitle = subtitle.trim().into();
        }
        if let Some(folder) = folder {
            if p.folder != folder.trim() {
                p.folder = folder.trim().into();
                // One made without agents has no swarm to find in the new folder.
                if !p.without_agents() {
                    p.kitchen.name.clear();
                    moved = true;
                }
            }
        }
    })?;
    if moved {
        b.swarm_pending(id, true);
        b.swarm_failed(id, false);
        let logged = crate::team::log(
            b,
            id,
            crate::store::ActionKind::OwnTeam,
            format!(
                "Selected {} for {}'s independent swarm; setup is pending.",
                project.folder, project.name
            ),
            Some(before.kitchen.clone()),
            project.kitchen.clone(),
        );
        match logged {
            Ok(action) => b.store().dismiss(&action.id)?,
            Err(error) => {
                b.store().modify_project(id, |p| {
                    p.folder = before.folder;
                    p.kitchen = before.kitchen;
                })?;
                return Err(error);
            }
        }
    }
    Ok(project)
}

pub(crate) fn same_project_folder(host: &str, a: &str, b: &str) -> bool {
    if host != LOCAL {
        return Path::new(a.trim_end_matches('/')) == Path::new(b.trim_end_matches('/'));
    }
    let canonical = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
    canonical(a) == canonical(b)
}

pub(crate) fn remote_folder(b: &KitchenBridge, host: &str, folder: &str) -> BResult<String> {
    let out = b.ssh(
        host,
        &format!("cd -- {} && pwd -P", crate::quote::sh_quote(folder)),
        Duration::from_secs(30),
    )?;
    if !out.success() {
        return Err(crate::bridge::BridgeError::Invalid(
            "Choose an existing folder on the project's Mac.".into(),
        ));
    }
    let path = out.stdout.trim_end_matches('\n');
    if !path.starts_with('/') || path.contains('\n') {
        return Err(crate::bridge::BridgeError::Invalid(
            "Could not resolve the project's folder.".into(),
        ));
    }
    Ok(path.to_string())
}

/// Prefer a running swarm, refusing to guess when the preferred folder match is ambiguous.
/// Closed entries are ignored; saved stopped conversations remain attached for safe Start agents.
fn attach_listed(
    b: &KitchenBridge,
    host: &str,
    listed: &[KitchenInfo],
    matches: impl Fn(&KitchenInfo) -> bool,
) -> BResult<Option<KitchenInfo>> {
    let mut found: Vec<_> = listed.iter().filter(|k| matches(k)).collect();
    if found.iter().any(|k| k.running) {
        found.retain(|k| k.running);
    } else {
        let mut saved = Vec::new();
        for k in found {
            let has_saved = match b.kitchen_call(host, &k.id, &["status"]) {
                Ok(status) => crate::bridge::parse_status(&status)?.sous().is_some(),
                Err(e) => match crate::kitchen_revive::not_open(&e) {
                    Some(saved) => saved,
                    None => return Err(e),
                },
            };
            if has_saved {
                saved.push(k);
            }
        }
        found = saved;
    }
    let kitchen = match found.as_slice() {
        [] => return Ok(None),
        [k] if !k.id.is_empty() => (*k).clone(),
        _ => return Err(crate::bridge::BridgeError::Refused("This folder has more than one swarm, so Yoke cannot tell which agents to use. Choose a folder with one swarm. No agents were started or changed.".into())),
    };
    Ok(Some(kitchen))
}

/// Record the chosen route after attachment checks, without changing another project's identity.
pub(crate) fn attached_route(
    b: &KitchenBridge,
    host: &str,
    k: &KitchenInfo,
) -> BResult<KitchenRef> {
    let route = KitchenRef {
        host: host.into(),
        name: k.name.clone(),
    };
    let projects = b.store().load_projects()?.unwrap_or_default();
    if projects.iter().any(|p| p.kitchen == route)
        && crate::kitchen_revive::last_id(b.store().dir(), &route).is_some_and(|id| id != k.id)
    {
        return Err(crate::bridge::BridgeError::Refused("Another project's agents have the same name on this Mac. Give the swarms distinct names before attaching this folder; the existing project's agents were kept.".into()));
    }
    crate::kitchen_revive::keep_id(b.store().dir(), &route, &k.id)?;
    Ok(route)
}

/// The refusal for a `kitchen open` that failed, as `said`, on agents a newer Kitchen saved. Kitchen
/// leaves them as they were, but gives the reason only in the log it names: its status calls them
/// closed, and the Kitchen Yoke installs lists no save format.
fn saved_by_newer(b: &KitchenBridge, host: &str, said: &str) -> Option<crate::bridge::BridgeError> {
    let (_, log) = said
        .split_once("supervisor exited (")?
        .1
        .split_once("; see ")?;
    let log = log.lines().next()?.trim_end();
    let argv = ["/usr/bin/tail", "-n", "1", log].map(String::from);
    let last = b.run(host, None, &argv, Duration::from_secs(10)).ok()?;
    let last = last.stdout;
    if !last.contains("UNSUPPORTED: state file") || !last.contains("uses kitchen format version") {
        return None;
    }
    let mac = if host == LOCAL { "this Mac" } else { host };
    Some(crate::bridge::BridgeError::Refused(format!(
        "This folder's agents use a newer version of the software that runs them, and Yoke can't work with that version on {mac} yet. No agents were started or changed. File a ticket from Help."
    )))
}

/// Resolve only a swarm in this project's folder, on the selected Mac.
pub fn ensure_kitchen_on(b: &KitchenBridge, host: &str, folder: &str) -> BResult<KitchenInfo> {
    if host == LOCAL {
        return ensure_kitchen(b, folder);
    }
    let folder = if folder == "/" {
        folder
    } else {
        folder.trim_end_matches('/')
    };
    let listed = b.list_kitchens(host)?;
    let matches = |k: &KitchenInfo, path: &str| {
        k.cwd
            .as_deref()
            .is_some_and(|cwd| (cwd == "/" && path == "/") || cwd.trim_end_matches('/') == path)
    };
    if let Some(k) = attach_listed(b, host, &listed, |k| matches(k, folder))? {
        return Ok(k);
    }
    let canonical = remote_folder(b, host, folder)?;
    let canonical = canonical.as_str();
    if let Some(k) = attach_listed(b, host, &listed, |k| matches(k, canonical))? {
        return Ok(k);
    }
    let same_folder =
        |ks: Vec<KitchenInfo>| ks.into_iter().find(|k| k.running && matches(k, canonical));
    let out = open_swarm(|args| {
        let argv: Vec<String> = (["kitchen"].iter().chain(args))
            .map(|a| a.to_string())
            .collect();
        b.run(host, Some(canonical), &argv, open_wait())
            .map_err(|e| match e {
                crate::bridge::BridgeError::Timeout(_) => slow_start(),
                crate::bridge::BridgeError::Unreachable(why)
                    if crate::bridge::may_have_run(host, &why) =>
                {
                    slow_start()
                }
                e => e,
            })
    })?;
    if let Some(newer) = saved_by_newer(b, host, &out.stderr) {
        return Err(newer);
    }
    if !out.success() {
        return Err(not_started(host, &out.stderr));
    }
    once_started(|| Ok(same_folder(b.list_kitchens(host)?))).and_then(|k| {
        attach_listed(b, host, &[k], |_| true)?.ok_or_else(|| {
            crate::bridge::BridgeError::Failed("The swarm's identity could not be saved.".into())
        })
    })
}

/// A start that wasn't confirmed in time, without what it had printed: the project's `on-open.sh`
/// prints there too.
fn slow_start() -> crate::bridge::BridgeError {
    crate::bridge::BridgeError::Refused(format!(
        "This project's swarm took too long to confirm and {}. Check its status before retrying.",
        crate::bridge::MAY_STILL_FINISH
    ))
}

/// The swarm just started, once `look` finds it. Its start went through, so one that can't be found
/// may still come up. A look that fails is tried again in the same time: each can be slow to fail.
fn once_started(mut look: impl FnMut() -> BResult<Option<KitchenInfo>>) -> BResult<KitchenInfo> {
    let until = std::time::Instant::now() + LISTED_TRIES * LISTED_PAUSE;
    let mut failed = None;
    let look = || match look() {
        Err(e) if std::time::Instant::now() < until => {
            failed = Some(e);
            Ok(None)
        }
        found => found,
    };
    until_listed(LISTED_TRIES, LISTED_PAUSE, look)
        .and_then(|found| match (found, failed) {
            (None, Some(e)) => Err(e),
            (found, _) => Ok(found),
        })
        .unwrap_or_else(|e| {
            eprintln!("yoke: listing a swarm just started: {e}");
            None
        })
        .ok_or_else(slow_start)
}

/// Why a `kitchen open` that printed `stderr` failed, as a refusal: the window hides a failed
/// command's words that name a tool, as "SSH" does. The project's `on-open.sh` prints there too,
/// and that can hold anything, so only Kitchen's own line of it is shown or logged, and is looked
/// for before the words of a start that ran out of time. One that sends the person to a terminal
/// is only logged, with its cause in Yoke's words where it is known: they start agents from Yoke.
fn not_started(host: &str, stderr: &str) -> crate::bridge::BridgeError {
    let last = |tag: &str| (stderr.lines().rev()).find_map(|line| line.strip_prefix(tag));
    let elsewhere = host != LOCAL;
    let place = if elsewhere { " on its Mac" } else { "" };
    let mac = if elsewhere { host } else { "this Mac" };
    let could_not = format!("Could not start this project's swarm{place}");
    let refused = |why: String| crate::bridge::BridgeError::Refused(why);
    if let Some(why) = last("ERR_KITCHEN ") {
        if !for_a_terminal(why) {
            return refused(format!("{could_not}: {why}"));
        }
        eprintln!("yoke: {could_not}: {why}");
        if why.contains("claude auth ") {
            // Settings shows nothing about another Mac's own sign-in.
            let look = if elsewhere {
                "Check that Claude Code is signed in on that Mac"
            } else {
                "Look at it in Settings → Accounts"
            };
            return refused(format!(
                "{could_not}: Claude's sign-in on {mac} couldn't be checked. {look}, then retry."
            ));
        }
    } else if let Some(why) = last("ERR_USAGE ") {
        // Kitchen refuses arguments it doesn't know before any script runs.
        eprintln!("yoke: {could_not}: {why}");
        return refused(format!(
            "{could_not}: Kitchen, the swarm engine on {mac}, is too old. Update it, then retry."
        ));
    } else if stderr.contains(crate::bridge::MAY_STILL_FINISH) {
        return slow_start();
    }
    let no_desktop = ["logged-in desktop session", "Bootstrap failed"];
    if elsewhere && no_desktop.iter().any(|said| stderr.contains(said)) {
        return refused(format!(
            "{could_not}. Log in to the selected Mac's desktop as its SSH account, then retry."
        ));
    }
    refused(format!(
        "{could_not}. Check its folder and setup, then retry."
    ))
}

/// Whether Kitchen's reason sends the person to a command or a log file. "kitchen" before another
/// word is taken as a command unless it reads as a noun, as in "the kitchen was not opened".
fn for_a_terminal(why: &str) -> bool {
    let noun = |before: &str| {
        let word = before.split_whitespace().next_back().unwrap_or("");
        before.ends_with(' ') && ["a", "the", "this"].contains(&word)
    };
    why.contains("claude auth ")
        || why.contains("supervisor.log")
        || why
            .match_indices("kitchen ")
            .any(|(at, _)| !noun(&why[..at]))
}

/// How long a start may take to confirm.
fn open_wait() -> Duration {
    #[cfg(test)]
    if let Some(wait) = tests::OPEN_WAIT.get() {
        return wait;
    }
    Duration::from_secs(120)
}

/// Start a new folder's swarm. A saved conversation is left to the safe Resume operation;
/// a refusal of `open` must never turn into a different command based on its wording.
fn open_swarm(
    mut open: impl FnMut(&[&str]) -> BResult<crate::exec::Output>,
) -> BResult<crate::exec::Output> {
    open(&["open", "--detach", "--no-wait"])
}

/// The saved or running kitchen for `folder`, starting a new one only when none exists.
/// A stopped one is attached to the project so its Agents panel can offer safe Start agents.
/// Claude's first-run screens are answered ahead: onboarding done and the folder trusted.
pub fn ensure_kitchen(b: &KitchenBridge, folder: &str) -> BResult<KitchenInfo> {
    let listed = b.list_kitchens(LOCAL)?;
    if let Some(k) = attach_listed(b, LOCAL, &listed, |k| {
        k.cwd
            .as_deref()
            .is_some_and(|cwd| same_project_folder(LOCAL, cwd, folder))
    })? {
        return Ok(k);
    }
    let failed = crate::bridge::BridgeError::Failed;
    let kitchen = PathBuf::from(b.tool(LOCAL, "kitchen")?);
    let claude = claude().ok_or_else(|| failed("install Claude Code first".into()))?;
    let tmux = tmux().ok_or_else(|| failed("install tmux first".into()))?;
    // Claude's config is changed only once the tools are there; through a link, the linked file.
    let link = store::home().join(".claude.json");
    let claude_json = std::fs::canonicalize(&link).unwrap_or(link);
    let mut config = match std::fs::read_to_string(&claude_json) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| {
            crate::bridge::BridgeError::Failed(format!("~/.claude.json can't be read: {e}"))
        })?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.into()),
    };
    let mut changed = false;
    for key in trust_keys(Path::new(folder)) {
        changed |= trust(&mut config, &key.display().to_string());
    }
    if changed {
        write_private(&claude_json, &config)?;
    }
    crate::accounts::trust_folders(b.store(), &[folder.to_string()]);
    // Everything kitchen's supervisor needs, on the PATH it keeps.
    let tools = kitchen_tools(&b.tools(LOCAL)?, &claude, &tmux);
    open_here(b, &kitchen, folder, &tools)?;
    once_started(|| Ok(kitchen_in(&b.list_kitchens(LOCAL)?, folder, true))).and_then(|k| {
        attach_listed(b, LOCAL, &[k], |_| true)?
            .ok_or_else(|| failed("The swarm's identity could not be saved.".into()))
    })
}

/// Start the swarm of `folder` on this Mac.
fn open_here(b: &KitchenBridge, kitchen: &Path, folder: &str, tools: &[String]) -> BResult<()> {
    let out = open_swarm(|args| {
        try_run(kitchen, args, Path::new(folder), tools, open_wait()).map_err(|e| match e {
            crate::exec::ExecError::Timeout { .. } => slow_start(),
            e => crate::bridge::BridgeError::Failed(format!("{}: {e}", kitchen.display())),
        })
    })?;
    if !out.success() {
        return Err(saved_by_newer(b, LOCAL, &out.stderr)
            .unwrap_or_else(|| not_started(LOCAL, &out.stderr)));
    }
    Ok(())
}

/// The kitchen whose folder is `folder` (the same real path), if listed; with
/// `running`, only a running one.
fn kitchen_in(kitchens: &[KitchenInfo], folder: &str, running: bool) -> Option<KitchenInfo> {
    let canon = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
    let want = canon(folder);
    kitchens
        .iter()
        .find(|k| (k.running || !running) && k.cwd.as_deref().is_some_and(|c| canon(c) == want))
        .cloned()
}

/// Replace `path` in one step with a file only the user can read: it holds account details.
pub(crate) fn write_private(path: &Path, config: &serde_json::Value) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let tmp = path.with_extension(format!("yoke-{}", ulid::Ulid::new()));
    let done = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| {
            std::io::Write::write_all(
                &mut f,
                &serde_json::to_vec_pretty(config).unwrap_or_default(),
            )
        })
        .and_then(|()| std::fs::rename(&tmp, path));
    if done.is_err() {
        // No stray copy of the account config.
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

/// A repo's top folder: a `.git` folder with a `HEAD`, or a linked worktree's `gitdir:` file.
fn repo_root(d: &Path) -> bool {
    let git = d.join(".git");
    git.join("HEAD").is_file()
        || (git.is_file() && std::fs::read_to_string(&git).is_ok_and(|s| s.starts_with("gitdir:")))
}

/// `kitchen open --no-wait` returns before the new kitchen is registered.
const LISTED_TRIES: u32 = 20;
const LISTED_PAUSE: Duration = Duration::from_millis(if cfg!(test) { 50 } else { 500 });

/// `look` until it finds something, at most `tries` times `pause` apart.
fn until_listed<T>(
    tries: u32,
    pause: Duration,
    mut look: impl FnMut() -> BResult<Option<T>>,
) -> BResult<Option<T>> {
    for i in 0..tries {
        if i > 0 {
            std::thread::sleep(pause);
        }
        if let Some(x) = look()? {
            return Ok(Some(x));
        }
    }
    Ok(None)
}

/// The folders to trust so Claude opens `folder` without asking: its real path, and the root of
/// the repo it is in. A Claude in a linked worktree of that repo (a kitchen cook's) is trusted
/// only through the main checkout's root, which this resolves to.
pub(crate) fn trust_keys(folder: &Path) -> Vec<PathBuf> {
    trust_keys_in(folder, &store::home())
}

/// The folder, plus its repo's main checkout: never home, `/` or anything above home, since
/// trusting a folder trusts all of it (a dotfiles repo in `~` would trust every project).
fn trust_keys_in(folder: &Path, home: &Path) -> Vec<PathBuf> {
    let real = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut keys = vec![real.clone()];
    let top = real
        .ancestors()
        .find(|d| repo_root(d))
        .filter(|top| !home.starts_with(top));
    if let Some(top) = top {
        // In a linked worktree `.git` is a file: `gitdir: <main>/.git/worktrees/<name>`, whose
        // commondir leads back to `<main>/.git`.
        let main = std::fs::read_to_string(top.join(".git"))
            .ok()
            .and_then(|s| Some(top.join(s.trim().strip_prefix("gitdir:")?.trim())))
            .and_then(|admin| {
                std::fs::read_to_string(admin.join("commondir"))
                    .ok()
                    .map(|c| admin.join(c.trim()))
            })
            .and_then(|common| Some(std::fs::canonicalize(common).ok()?.parent()?.to_path_buf()));
        let main = main.unwrap_or_else(|| top.to_path_buf());
        if !home.starts_with(&main) {
            keys.push(main);
        }
    }
    keys.dedup();
    keys
}

/// Mark Claude's onboarding done and `folder` trusted; whether anything changed.
pub(crate) fn trust(config: &mut serde_json::Value, folder: &str) -> bool {
    let Some(c) = config.as_object_mut() else {
        return false;
    };
    let before = serde_json::Value::Object(c.clone());
    c.insert("hasCompletedOnboarding".into(), true.into());
    let projects = c.entry("projects").or_insert_with(|| serde_json::json!({}));
    if let Some(p) = projects.as_object_mut() {
        let entry = p.entry(folder).or_insert_with(|| serde_json::json!({}));
        if let Some(e) = entry.as_object_mut() {
            e.insert("hasTrustDialogAccepted".into(), true.into());
        }
    }
    serde_json::Value::Object(c.clone()) != before
}

pub(crate) fn get(url: &str) -> Result<Vec<u8>, String> {
    let r = ureq::get(url)
        .timeout(Duration::from_secs(600))
        .call()
        .map_err(|e| format!("{url}: {e}"))?;
    let mut body = Vec::new();
    r.into_reader()
        .take(400 << 20)
        .read_to_end(&mut body)
        .map_err(|e| format!("{url}: {e}"))?;
    Ok(body)
}

fn sha256(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The sum `sums` (`<sha256>  <name>` lines) lists for `name`.
fn sum_for<'a>(sums: &'a str, name: &str) -> Option<&'a str> {
    sums.lines().find_map(|l| {
        l.split_once("  ")
            .filter(|(_, n)| *n == name)
            .map(|(s, _)| s)
    })
}

fn arch(arm: &'static str, intel: &'static str) -> &'static str {
    if std::env::consts::ARCH == "aarch64" {
        arm
    } else {
        intel
    }
}

/// Write `data` as an executable `dir/name`, replacing any old one in one step.
fn place(dir: &Path, name: &str, data: &[u8]) -> Result<String, String> {
    let tmp = dir.join(format!(".{name}.yoke-{}", ulid::Ulid::new()));
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o755))
        .map_err(|e| e.to_string())?;
    let to = dir.join(name);
    std::fs::rename(&tmp, &to).map_err(|e| e.to_string())?;
    Ok(to.display().to_string())
}

/// Choose for the destination Mac, never for the main Mac running Yoke.
fn kitchen_asset_for(target_arch: &str) -> Result<&'static str, String> {
    match target_arch {
        "arm64" | "aarch64" => Ok("kitchen-darwin-arm64"),
        "x86_64" => Ok("kitchen-darwin-x86_64"),
        _ => Err("unsupported worker Mac architecture".into()),
    }
}

/// `bin`, if it is the build of `asset` this Yoke names.
fn verified_kitchen_bytes(asset: &str, bin: Vec<u8>) -> Result<Vec<u8>, String> {
    let want = KITCHEN_SHA256.iter().find(|(name, _)| *name == asset);
    if want.is_none_or(|(_, sum)| sha256(&bin) != *sum) {
        return Err(format!(
            "{asset} {KITCHEN_VERSION} isn't the build this Yoke was tested with"
        ));
    }
    Ok(bin)
}

/// The named kitchen for the destination Mac, checked against the checksum in this file.
/// Callers can then transfer these verified bytes through the existing SSH bridge.
pub(crate) fn kitchen_binary_for(target_arch: &str) -> Result<Vec<u8>, String> {
    let asset = kitchen_asset_for(target_arch)?;
    verified_kitchen_bytes(
        asset,
        get(&format!("{KITCHEN_RELEASES}{KITCHEN_VERSION}/{asset}"))?,
    )
}

/// When the kitchen Yoke runs on this Mac is an older one of its own than this Yoke names, install
/// the named one beside it and run that from now on. Each kitchen stays on the build that serves it
/// until it is next started (`kitchen_builds`). Any other kitchen is left as it is.
pub fn update_kitchen(b: &KitchenBridge) -> Result<(), String> {
    update_kitchen_with(b, install_kitchen)
}

fn update_kitchen_with(
    b: &KitchenBridge,
    install: impl FnOnce(&Path) -> Result<String, String>,
) -> Result<(), String> {
    let runs = b.tool(LOCAL, "kitchen").map_err(|e| e.to_string())?;
    let runs = std::fs::canonicalize(runs).map_err(|e| e.to_string())?;
    let older = runs.to_str().and_then(kitchen_builds::older_than_named);
    // `~/.yoke`, above `kitchen/VERSION/kitchen`.
    let Some(yoke) = runs.ancestors().nth(3).filter(|_| older == Some(true)) else {
        return Ok(());
    };
    if yoke.file_name().is_none_or(|n| n != ".yoke") {
        return Ok(());
    }
    let path = install(yoke)?;
    b.set_tool("kitchen", Some(&path))
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Install the named kitchen under `yoke` (`~/.yoke`), leaving any other kitchen on this Mac alone.
pub fn install_kitchen(yoke: &Path) -> Result<String, String> {
    keep_kitchen(yoke, &kitchen_binary_for(std::env::consts::ARCH)?)
}

/// Write `bin` as `kitchen/VERSION/kitchen` under `yoke`, and point `kitchen/current` at that
/// folder: where the tool lookup finds it, on this Mac or from another. The version's folder is
/// then read-only. `kitchen update` replaces the file it runs from and restarts every supervisor
/// on the Mac, the person's own included; it first makes a lock file beside itself, so from this
/// folder it stops there, with nothing changed.
fn keep_kitchen(yoke: &Path, bin: &[u8]) -> Result<String, String> {
    let all = yoke.join("kitchen");
    let dir = all.join(KITCHEN_VERSION);
    let mode = |mode| {
        std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(mode))
            .map_err(|e| e.to_string())
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    mode(0o755)?;
    let placed = place(&dir, "kitchen", bin);
    mode(0o555)?;
    let placed = placed?;
    let link = all.join(format!(".current.yoke-{}", ulid::Ulid::new()));
    std::os::unix::fs::symlink(KITCHEN_VERSION, &link).map_err(|e| e.to_string())?;
    std::fs::rename(&link, all.join("current")).map_err(|e| e.to_string())?;
    Ok(placed)
}

/// Read CPU types directly: lipo is a developer-tools shim on some people's Macs.
fn macho_supports(bytes: &[u8], target_arch: &str) -> bool {
    let cpu = match target_arch {
        "arm64" | "aarch64" => 0x0100000c,
        "x86_64" => 0x01000007,
        _ => return false,
    };
    let Some(magic) = bytes.get(..4) else {
        return false;
    };
    let word = |at: usize, little: bool| -> Option<u32> {
        let raw: [u8; 4] = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(if little {
            u32::from_le_bytes(raw)
        } else {
            u32::from_be_bytes(raw)
        })
    };
    let (little, stride) = match magic {
        [0xca, 0xfe, 0xba, 0xbe] => (false, 20),
        [0xbe, 0xba, 0xfe, 0xca] => (true, 20),
        [0xca, 0xfe, 0xba, 0xbf] => (false, 32),
        [0xbf, 0xba, 0xfe, 0xca] => (true, 32),
        [0xcf, 0xfa, 0xed, 0xfe] => return bytes.len() >= 32 && word(4, true) == Some(cpu),
        [0xfe, 0xed, 0xfa, 0xcf] => return bytes.len() >= 32 && word(4, false) == Some(cpu),
        _ => return false,
    };
    let Some(count) = word(4, little) else {
        return false;
    };
    count > 0
        && count <= 64
        && bytes.len() >= 8 + count as usize * stride
        && (0..count as usize).any(|i| word(8 + i * stride, little) == Some(cpu))
}

/// The signed app bundle supplies tmux, never an arbitrary PATH executable.
pub(crate) fn worker_tmux_for(target_arch: &str) -> Result<Vec<u8>, String> {
    let path = bundled_tmux().ok_or("this build has no bundled session host")?;
    let bytes = std::fs::read(path).map_err(|_| "couldn't read the bundled session host")?;
    if !macho_supports(&bytes, target_arch) {
        return Err("this build has no session host for the worker's architecture".into());
    }
    Ok(bytes)
}

/// bd's tarball for this Mac, named in its `checksums.txt`.
fn bd_asset(sums: &str) -> Option<&str> {
    let tail = format!("_darwin_{}.tar.gz", arch("arm64", "amd64"));
    sums.lines()
        .filter_map(|l| l.split_once("  ").map(|(_, n)| n))
        .find(|n| n.starts_with("beads_") && n.ends_with(&tail))
}

pub fn install_bd(dir: &Path) -> Result<String, String> {
    let sums = String::from_utf8(get(&format!("{BD_RELEASES}{BD_VERSION}/checksums.txt"))?)
        .map_err(|e| e.to_string())?;
    let asset = bd_asset(&sums).ok_or("bd's release has no build for this Mac")?;
    let tarball = get(&format!("{BD_RELEASES}{BD_VERSION}/{asset}"))?;
    if Some(sha256(&tarball).as_str()) != sum_for(&sums, asset) {
        return Err(format!("{asset} doesn't match its checksum"));
    }
    let work = tempfile_dir()?;
    std::fs::write(work.join("bd.tar.gz"), &tarball).map_err(|e| e.to_string())?;
    let ok = std::process::Command::new("/usr/bin/tar")
        .args(["xzf", "bd.tar.gz", "./bd"])
        .current_dir(&work)
        .status()
        .map_err(|e| e.to_string())?;
    let bin = std::fs::read(work.join("bd")).map_err(|e| format!("bd's tarball: {e}"));
    let _ = std::fs::remove_dir_all(&work);
    if !ok.success() {
        return Err("bd's tarball couldn't be unpacked".into());
    }
    place(dir, "bd", &bin?)
}

fn tempfile_dir() -> Result<PathBuf, String> {
    let d = std::env::temp_dir().join(format!("yoke-setup-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_named_project_with_no_folder_gets_a_new_folder_under_projects() {
        let home = tempfile::tempdir().unwrap();
        let (folder, made) =
            super::folder_for_new(home.path(), super::LOCAL, "", "Alligator Simulator").unwrap();
        let want = home.path().join("Projects/Alligator-Simulator");
        assert_eq!(folder, want.to_str().unwrap());
        assert_eq!(made.as_deref(), Some(want.as_path()));
        assert!(want.is_dir());
    }

    #[test]
    fn a_taken_folder_name_gets_a_free_variant_and_is_never_reused() {
        let home = tempfile::tempdir().unwrap();
        let taken = home.path().join("Projects/Game");
        std::fs::create_dir_all(&taken).unwrap();
        std::fs::write(taken.join("keep.txt"), "mine").unwrap();
        std::fs::write(home.path().join("Projects/Game-2"), "a file, not a folder").unwrap();
        let (folder, _) = super::folder_for_new(home.path(), super::LOCAL, " ", "Game").unwrap();
        assert_eq!(
            folder,
            home.path().join("Projects/Game-3").to_str().unwrap()
        );
        assert_eq!(
            std::fs::read_to_string(taken.join("keep.txt")).unwrap(),
            "mine"
        );
        assert_eq!(std::fs::read_dir(&taken).unwrap().count(), 1);
    }

    #[test]
    fn a_name_that_would_leave_projects_stays_inside_it() {
        for (name, want) in [
            ("../etc", "etc"),
            ("a/b: c", "ab-c"),
            ("...", "Project"),
            ("", "Project"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let (folder, _) = super::folder_for_new(home.path(), super::LOCAL, "", name).unwrap();
            assert_eq!(
                folder,
                home.path().join("Projects").join(want).to_str().unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn a_long_name_gets_a_folder_name_the_disk_takes() {
        // 3-byte letters: 66 fit in 200 bytes, so the cut falls inside the 67th and drops it.
        // 4-byte letters (CJK Extension B): 50 fit.
        for (name, kept) in [
            ("é".repeat(300), "é".repeat(100)),
            ("字".repeat(100), "字".repeat(66)),
            ("𠀀".repeat(80), "𠀀".repeat(50)),
        ] {
            let home = tempfile::tempdir().unwrap();
            let (folder, _) = super::folder_for_new(home.path(), super::LOCAL, "", &name).unwrap();
            assert_eq!(
                folder,
                home.path().join("Projects").join(kept).to_str().unwrap()
            );
        }
    }

    #[test]
    fn a_folder_that_cant_be_made_says_so_in_plain_words() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("Projects"), "a file, not a folder").unwrap();
        let e = super::folder_for_new(home.path(), super::LOCAL, "", "Chef").unwrap_err();
        assert!(matches!(
            e,
            crate::bridge::BridgeError::Failed(m)
                if m == "Couldn't make a folder for it in ~/Projects. Use an existing folder instead."
        ));
    }

    #[test]
    fn a_mac_with_no_agents_adds_a_project_people_can_use_and_agents_can_come_later() {
        let mut rig = crate::bridge::tests::Rig::new();
        rig.take_agent_tools();
        let b = &rig.bridge;
        let home = tempfile::tempdir().unwrap();
        // Nothing here can start a swarm, or answer as one.
        rig.kitchen_cases("  *) echo 'no swarm engine' >&2; exit 1 ;;");
        let add = |folder: &str, name: &str| {
            super::add_project(
                b,
                home.path(),
                LOCAL,
                folder,
                name,
                Default::default(),
                false,
            )
        };
        let p = add("", "Garden club").unwrap();
        assert_eq!(p.name, "Garden club");
        assert!(home.path().join("Projects/Garden-club").is_dir());
        assert!(p.without_agents(), "{p:?}");
        assert!(!rig.calls().iter().any(|c| c.iter().any(|a| a == "open")));
        let logged = crate::team::last_undoable(b, &p.id).unwrap().unwrap();
        assert!(
            logged
                .summary
                .starts_with("Added Garden club without agents in "),
            "{}",
            logged.summary
        );
        // The same folder again is the same project, and a second one is apart from it.
        assert_eq!(add(&p.folder, "Again").unwrap(), p);
        let other = add("", "Book club").unwrap();
        assert_ne!(other.kitchen, p.kitchen);
        assert!(add("/no/such/folder", "Nowhere").is_err());

        // Looking at it, launching, Stop and a change of folder find no swarm and start none.
        assert_eq!(b.status(&p).unwrap().agents, []);
        assert!(b.kitchen_of(&p).is_err());
        let report = crate::team::prepare_swarms(b, &|| true).unwrap();
        assert_eq!(report.ready.len(), 2);
        assert_eq!((report.failed, report.message), (vec![], None));
        assert!(!crate::team::offer(b, &p.id).unwrap());
        assert_eq!(b.project_kitchens().unwrap(), []);
        let elsewhere = tempfile::tempdir().unwrap();
        let folder = elsewhere.path().to_str().unwrap();
        let moved = super::edit_project(b, &p.id, "Garden club", None, Some(folder)).unwrap();
        assert_eq!(
            (moved.folder.as_str(), &moved.kitchen),
            (folder, &p.kitchen)
        );
        assert!(!rig.calls().iter().any(|c| c.iter().any(|a| a == "open")));

        // With the tools installed since, a launch still starts none: only asking does.
        rig.give_agent_tools();
        // Once a swarm can run in its folder, asking gives the project its own.
        rig.kitchen_cases(&format!(
            "  ls) echo '{{\"kitchens\":[{{\"id\":\"g1\",\"name\":\"garden\",\"cwd\":\"{folder}\",\"running\":true}}]}}' ;;"
        ));
        let b = &rig.bridge;
        crate::team::prepare_swarms(b, &|| true).unwrap();
        assert!(b.store().get_project(&p.id).unwrap().without_agents());
        assert_eq!(b.project_kitchens().unwrap(), []);
        let action = crate::team::give_own_team(b, &p.id).unwrap();
        assert!(
            action.summary.ends_with("Previous swarm: none."),
            "{action:?}"
        );
        let now = b.store().get_project(&p.id).unwrap();
        assert_eq!(now.kitchen.name, "garden");
        let own = std::slice::from_ref(&now.kitchen);
        assert_eq!(b.project_kitchens().unwrap(), own);
        // Undo leaves the project with no agents again, and Stop still reaches the ones that ran.
        assert_eq!(
            crate::team::last_undoable(b, &p.id).unwrap(),
            Some(action.clone())
        );
        crate::team::undo(b, &action.id).unwrap();
        assert_eq!(b.store().get_project(&p.id).unwrap().kitchen, p.kitchen);
        assert_eq!(b.project_kitchens().unwrap(), own);
        // Opening its folder for a lead agent, in setup, asks for them too.
        let opened = super::open_with_storage(b, LOCAL, folder, "", Default::default()).unwrap();
        assert_eq!((&opened.id, &opened.kitchen), (&p.id, &now.kitchen));
    }

    #[test]
    fn without_agents_a_swarm_already_running_in_the_folder_is_still_used() {
        let rig = crate::bridge::tests::Rig::new();
        let home = tempfile::tempdir().unwrap();
        let p = super::add_project(
            &rig.bridge,
            home.path(),
            LOCAL,
            "/work/chef",
            "Chef",
            Default::default(),
            true,
        )
        .unwrap();
        assert_eq!(p.kitchen.name, "chef");
    }

    #[test]
    fn a_swarm_that_cant_start_where_the_tools_are_still_stops_the_add() {
        let made = tempfile::tempdir().unwrap();
        let dir = made.path().join("New");
        std::fs::create_dir(&dir).unwrap();
        let (mut rig, folder) = opening("echo 'no room' >&2; exit 1");
        // Another Mac's project needs that Mac's tools, whatever this one lacks.
        rig.take_agent_tools();
        let e = super::open_in(
            &rig.bridge,
            "box",
            &folder,
            "New",
            Default::default(),
            Some(&dir),
            true,
        );
        let e = e.unwrap_err().to_string();
        assert!(e.starts_with("Could not start this project's swarm"), "{e}");
        assert!(!dir.exists());
        assert!(rig
            .bridge
            .store()
            .load_projects()
            .unwrap()
            .unwrap_or_default()
            .is_empty());
    }

    #[test]
    fn a_new_folder_goes_again_only_when_its_swarm_couldnt_start() {
        // Both cases stay off this Mac's own ~/.claude.json: a local kitchen the rig doesn't list
        // would have its folder trusted there. The first goes to another Mac through the rig's
        // ssh; the second to the rig's kitchen already running in /work/chef.
        let made = tempfile::tempdir().unwrap();
        let dir = made.path().join("New");
        std::fs::create_dir(&dir).unwrap();
        let (rig, folder) = opening("echo 'no room' >&2; exit 1");
        let e = super::open_in(
            &rig.bridge,
            "box",
            &folder,
            "New",
            Default::default(),
            Some(&dir),
            true,
        )
        .unwrap_err();
        assert!(
            e.to_string()
                .contains("Could not start this project's swarm"),
            "{e}"
        );
        assert!(!dir.exists());

        // A start that wasn't confirmed in time may still finish there, so it stays and is named.
        std::fs::create_dir(&dir).unwrap();
        // So does one whose start went through but that can't be listed after.
        let unlisted = crate::bridge::tests::Rig::new();
        let there = unlisted.dir.path().canonicalize().unwrap();
        unlisted.kitchen_cases(
            "  open) : > \"$(dirname \"$0\")/up\" ;;\n  ls) [ ! -e \"$(dirname \"$0\")/up\" ] || exit 1; echo '{\"kitchens\":[]}' ;;",
        );
        let unlisted = (unlisted, there.display().to_string());
        for (slow, folder) in [opening("echo 'it may still finish' >&2; exit 1"), unlisted] {
            let e = super::open_in(
                &slow.bridge,
                "box",
                &folder,
                "New",
                Default::default(),
                Some(&dir),
                true,
            )
            .unwrap_err();
            assert_eq!(
                e.to_string(),
                format!("This project's swarm took too long to confirm and may still finish in {}. To try again, choose that folder under Use an existing folder.", dir.display())
            );
            assert!(dir.exists());
        }
        std::fs::remove_dir(&dir).unwrap();

        // Its log can't be written: the add fails after its swarm started there, so it stays.
        std::fs::create_dir(&dir).unwrap();
        let rig = crate::bridge::tests::Rig::new();
        let other = rig
            .bridge
            .store()
            .add_project(
                "Yoke",
                "/y",
                crate::store::KitchenRef {
                    host: super::LOCAL.into(),
                    name: "yoke".into(),
                },
            )
            .unwrap();
        crate::project_forget::tests::seed(&rig.bridge, &other.id, true);
        crate::project_forget::tests::seed_sketch(&rig.bridge, &other.id);
        std::fs::create_dir_all(rig.bridge.store().dir().join("project-actions.json")).unwrap();
        let e = super::open_in(
            &rig.bridge,
            super::LOCAL,
            "/work/chef",
            "Chef",
            Default::default(),
            Some(&dir),
            true,
        )
        .unwrap_err();
        assert!(e.to_string().contains("couldn't record the add"), "{e}");
        assert!(dir.is_dir());
        // A project forgotten this way is new, so nothing of its own is left; another's stays.
        crate::project_forget::tests::assert_kept(&rig.bridge, &other.id, true);
        let libraries: Vec<_> = std::fs::read_dir(rig.bridge.store().dir().join("library"))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(libraries, [other.id.as_str()]);
        assert_eq!(rig.bridge.config().sparkle_projects, [other.id.as_str()]);
    }

    #[test]
    fn a_chosen_folder_or_another_mac_adds_as_before() {
        let home = tempfile::tempdir().unwrap();
        let (folder, made) =
            super::folder_for_new(home.path(), super::LOCAL, " /tmp/mine ", "Mine").unwrap();
        assert_eq!((folder.as_str(), made), ("/tmp/mine", None));
        let (folder, made) = super::folder_for_new(home.path(), "imac", "/Users/x/p", "P").unwrap();
        assert_eq!((folder.as_str(), made), ("/Users/x/p", None));
        assert!(super::folder_for_new(home.path(), "imac", "", "P").is_err());
        assert!(!home.path().join("Projects").exists());
    }

    #[test]
    fn bundled_worker_architectures_are_read_without_launching_developer_tools() {
        let mut fat = vec![0u8; 48];
        fat[..4].copy_from_slice(&[0xca, 0xfe, 0xba, 0xbe]);
        fat[4..8].copy_from_slice(&2u32.to_be_bytes());
        fat[8..12].copy_from_slice(&0x0100000cu32.to_be_bytes());
        fat[28..32].copy_from_slice(&0x01000007u32.to_be_bytes());
        for arch in ["arm64", "aarch64", "x86_64"] {
            assert!(super::macho_supports(&fat, arch));
        }
        assert!(!super::macho_supports(&fat[..47], "arm64"));
        assert!(!super::macho_supports(&fat, "other"));
        let mut thin = vec![0u8; 32];
        thin[..4].copy_from_slice(&[0xcf, 0xfa, 0xed, 0xfe]);
        thin[4..8].copy_from_slice(&0x0100000cu32.to_le_bytes());
        assert!(super::macho_supports(&thin, "arm64"));
        assert!(!super::macho_supports(&thin, "x86_64"));
        assert!(!super::macho_supports(b"invalid", "arm64"));
    }
    #[test]
    fn worker_engine_asset_uses_the_destination_architecture() {
        assert_eq!(
            super::kitchen_asset_for("arm64").unwrap(),
            "kitchen-darwin-arm64"
        );
        assert_eq!(
            super::kitchen_asset_for("aarch64").unwrap(),
            "kitchen-darwin-arm64"
        );
        assert_eq!(
            super::kitchen_asset_for("x86_64").unwrap(),
            "kitchen-darwin-x86_64"
        );
        assert!(super::kitchen_asset_for("$(uname)").is_err());
    }

    #[test]
    fn a_kitchen_other_than_the_named_build_is_refused() {
        for asset in ["kitchen-darwin-arm64", "kitchen-darwin-x86_64", "kitchen"] {
            assert_eq!(
                super::verified_kitchen_bytes(asset, b"another build".to_vec()).unwrap_err(),
                format!("{asset} 0.1.0-39 isn't the build this Yoke was tested with")
            );
        }
    }

    #[test]
    fn sign_in_finds_the_claude_add_agent_found_outside_the_usual_folders() {
        let d = tempfile::tempdir().unwrap();
        let elsewhere = d.path().join("npm-global/bin");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let empty = d.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(claude_in(&empty, &[], None), None);
        // Only a file named claude, given as an absolute path, is kept.
        let other = elsewhere.join("node");
        std::fs::write(&other, "").unwrap();
        assert_eq!(claude_path(&other), None);
        assert_eq!(claude_path(Path::new("npm-global/bin/claude")), None);
        let claude = elsewhere.join("claude");
        std::fs::write(&claude, "").unwrap();
        let kept = claude_path(&claude);
        assert_eq!(kept, Some(claude.clone()));
        assert_eq!(claude_in(&empty, &[], kept.clone()), Some(claude.clone()));
        // An install in Yoke's own folder still comes first.
        let own = d.path().join("own");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(own.join("claude"), "").unwrap();
        assert_eq!(claude_in(&own, &[], kept), Some(own.join("claude")));
    }

    use super::*;

    /// The key kitchen's releases are signed with (the one kitchen's own updater trusts).
    const KITCHEN_KEY: &str = "RWSedcUWMQFtSqUudjZcwrlSNZhdpiJg41KYmGVXvc9oR1B8+ww7f4eF";
    // The named kitchen release's own SHA256SUMS and signature.
    const SUMS: &str = include_str!("../tests/fixtures/kitchen-SHA256SUMS");
    const SIG: &str = include_str!("../tests/fixtures/kitchen-SHA256SUMS.minisig");

    #[test]
    fn the_named_kitchen_is_the_one_its_release_signed() {
        use minisign_verify::{PublicKey, Signature};
        let sig = Signature::decode(SIG).unwrap();
        PublicKey::from_base64(KITCHEN_KEY)
            .unwrap()
            .verify(SUMS.as_bytes(), &sig, false)
            .expect("signed by kitchen's release key");
        assert_eq!(
            sig.trusted_comment(),
            format!("kitchen v{KITCHEN_VERSION}"),
            "signed for this release"
        );
        for (asset, sum) in KITCHEN_SHA256 {
            assert_eq!(sum_for(SUMS, asset), Some(sum), "{asset}");
        }
        assert_eq!(sum_for(SUMS, "kitchen-darwin"), None, "whole names only");
    }

    /// Lets the test's folder be deleted, also when the test fails.
    struct Unlock(PathBuf);
    impl Drop for Unlock {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(
                self.0.join("kitchen").join(KITCHEN_VERSION),
                std::os::unix::fs::PermissionsExt::from_mode(0o755),
            );
        }
    }

    /// A stand-in kitchen whose `update` does what the real one does first, then what it must not
    /// get to: replace its own file and restart every supervisor.
    const UPDATER: &str = "#!/bin/sh\nself=$(dirname \"$0\")\n[ \"$1\" = update ] || { echo tested; exit; }\n: > \"$self/.kitchen.update.lock\" || exit 1\nprintf '#!/bin/sh\\necho newest\\n' > \"$self/new\"\nmv -f \"$self/new\" \"$self/kitchen\"\necho restarted > \"$self/../../restarted\"\n";

    #[test]
    fn yokes_kitchen_leaves_the_persons_own_alone_and_cant_be_updated_from_under_it() {
        let home = tempfile::tempdir().unwrap();
        let own = home.path().join(".local/bin");
        std::fs::create_dir_all(&own).unwrap();
        place(&own, "kitchen", b"#!/bin/sh\necho theirs\n").unwrap();
        let yoke = home.path().join(".yoke");
        let _unlock = Unlock(yoke.clone());
        let path = keep_kitchen(&yoke, UPDATER.as_bytes()).unwrap();
        assert_eq!(
            Path::new(&path),
            yoke.join("kitchen").join(KITCHEN_VERSION).join("kitchen")
        );
        let says = |program: &Path, arg: &str| {
            let out = std::process::Command::new(program)
                .arg(arg)
                .output()
                .unwrap();
            (out.status.success(), String::from_utf8(out.stdout).unwrap())
        };
        let ours = Path::new(&path);
        assert!(!says(ours, "update").0, "an update from Yoke's copy fails");
        assert!(!yoke.join("restarted").exists(), "nothing was restarted");
        assert_eq!(says(ours, "ls"), (true, "tested\n".into()));
        assert_eq!(says(&own.join("kitchen"), "ls"), (true, "theirs\n".into()));
        // Beside another version, and with a damaged copy of this one: `current` is this one,
        // replaced and as closed as before.
        let other = yoke.join("kitchen/0.1.0-100");
        std::fs::create_dir(&other).unwrap();
        std::fs::remove_file(yoke.join("kitchen/current")).unwrap();
        std::os::unix::fs::symlink("0.1.0-100", yoke.join("kitchen/current")).unwrap();
        assert_eq!(keep_kitchen(&yoke, UPDATER.as_bytes()).unwrap(), path);
        let current = yoke.join("kitchen/current/kitchen");
        assert_eq!(says(&current, "ls"), (true, "tested\n".into()));
        assert!(!says(&current, "update").0);
        assert_eq!(says(&current, "ls"), (true, "tested\n".into()));
    }

    #[test]
    fn a_newly_named_kitchen_is_put_beside_an_older_one_of_yokes_and_no_other() {
        let rig = crate::bridge::tests::Rig::new();
        let home = std::fs::canonicalize(rig.dir.path()).unwrap();
        let yoke = home.join(".yoke");
        let _unlock = Unlock(yoke.clone());
        let at = |v: &str| yoke.join("kitchen").join(v);
        let add = |dir: &Path| {
            std::fs::create_dir_all(dir).unwrap();
            place(dir, "kitchen", b"#!/bin/sh\n").unwrap()
        };
        let runs = |path: &str| {
            rig.bridge.set_tool("kitchen", Some(path)).unwrap();
            let mut asked = 0;
            let done = update_kitchen_with(&rig.bridge, |yoke| {
                asked += 1;
                keep_kitchen(yoke, UPDATER.as_bytes())
            });
            done.unwrap();
            (asked, rig.bridge.tool(LOCAL, "kitchen").unwrap())
        };
        let theirs = add(&home.join("theirs/kitchen/0.1.0-1"));
        let newer = add(&at("0.1.0-9999"));
        for left in [theirs, newer] {
            assert_eq!(runs(&left), (0, left.clone()));
        }
        let old = add(&at("0.1.0-38"));
        std::os::unix::fs::symlink("0.1.0-38", at("current")).unwrap();
        let named = at(KITCHEN_VERSION).join("kitchen").display().to_string();
        let current = at("current").join("kitchen").display().to_string();
        for older in [old.clone(), current] {
            let _ = std::fs::remove_file(at("current"));
            std::os::unix::fs::symlink("0.1.0-38", at("current")).unwrap();
            assert_eq!(runs(&older), (1, named.clone()));
        }
        assert!(Path::new(&old).is_file(), "kitchens it serves still use it");
        assert_eq!(runs(&named), (0, named.clone()));
    }

    #[test]
    fn ci_tests_the_bd_setup_installs() {
        let ci =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.github/workflows/ci.yml");
        let ci = std::fs::read_to_string(ci).expect("read .github/workflows/ci.yml");
        let pins: Vec<&str> = ci
            .lines()
            .filter_map(|l| l.trim().strip_prefix("BD_VERSION:"))
            .map(str::trim)
            .collect();
        assert_eq!(
            pins,
            [BD_VERSION],
            "ci.yml pins BD_VERSION once, unquoted, to setup.rs's BD_VERSION"
        );
    }

    /// Live: the real releases, verified and run. `cargo test -- --ignored setup::`
    #[test]
    #[ignore]
    fn kitchen_and_bd_install_from_their_releases_and_run() {
        let d = tempfile::tempdir().unwrap();
        let _unlock = Unlock(d.path().into());
        for (path, version) in [
            (install_kitchen(d.path()).unwrap(), "kitchen 0.1.0 (39)"),
            (install_bd(d.path()).unwrap(), "bd version "),
        ] {
            let out = std::process::Command::new(&path)
                .arg("--version")
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            let line = String::from_utf8_lossy(&out.stdout).to_string();
            println!("{path}: {}", line.trim());
            assert!(line.starts_with(version), "{line}");
        }
    }

    #[test]
    fn bds_tarball_is_found_by_name_in_its_checksums() {
        let sums = "aa  beads_1.4.0_darwin_amd64.tar.gz\nbb  beads_1.4.0_darwin_arm64.tar.gz\ncc  beads_1.4.0_linux_arm64.tar.gz\n";
        let want = if std::env::consts::ARCH == "aarch64" {
            "beads_1.4.0_darwin_arm64.tar.gz"
        } else {
            "beads_1.4.0_darwin_amd64.tar.gz"
        };
        assert_eq!(bd_asset(sums), Some(want));
    }

    #[test]
    fn the_kitchen_gets_every_tools_folder_wherever_each_was_found() {
        let mut found = crate::store::ToolPaths::default();
        found.set("kitchen", Some("/opt/homebrew/bin/kitchen".into()));
        found.set("bd", Some("/Users/x/go/bin/bd".into()));
        let path = crate::exec::path_for(
            &kitchen_tools(
                &found,
                Path::new("/Users/x/.local/bin/claude"),
                Path::new("/Users/x/.local/bin/tmux"),
            )
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        );
        for dir in [
            "/opt/homebrew/bin",
            "/Users/x/go/bin",
            "/Users/x/.local/bin",
        ] {
            assert!(path.split(':').any(|d| d == dir), "{dir} in {path}");
        }
    }

    #[test]
    fn a_failed_config_write_leaves_no_copy_behind() {
        let d = tempfile::tempdir().unwrap();
        // A folder where the file should be: the rename fails.
        let target = d.path().join("claude.json");
        std::fs::create_dir(&target).unwrap();
        assert!(write_private(&target, &serde_json::json!({"secret": 1})).is_err());
        let left: Vec<_> = std::fs::read_dir(d.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, vec![std::ffi::OsString::from("claude.json")]);
    }

    #[test]
    fn claudes_config_stays_private_and_a_linked_one_is_written_through_its_link() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let real = d.path().join("dotfiles-claude.json");
        std::fs::write(&real, "{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o644)).unwrap();
        let link = d.path().join(".claude.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_private(
            &std::fs::canonicalize(&link).unwrap(),
            &serde_json::json!({"hasCompletedOnboarding": true}),
        )
        .unwrap();
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(std::fs::read_to_string(&link)
            .unwrap()
            .contains("hasCompletedOnboarding"));
    }

    #[test]
    fn a_project_only_gets_the_kitchen_of_its_own_folder() {
        let d = tempfile::tempdir().unwrap();
        let site = d.path().join("site");
        std::fs::create_dir(&site).unwrap();
        let k = |name: &str, cwd: &Path, running: bool| KitchenInfo {
            id: name.into(),
            name: name.into(),
            cwd: Some(cwd.display().to_string()),
            running,
        };
        let parent = k("yoke", d.path(), true);
        let ks = vec![parent.clone(), k("site", &site, false)];
        let folder = format!("{}/./site", d.path().display());
        // Only a stopped kitchen in the folder: a new one is opened, never the parent's.
        assert_eq!(kitchen_in(&ks, &folder, true), None);
        assert_eq!(kitchen_in(&ks, &folder, false).unwrap().name, "site");
        let ks = vec![parent, k("site", &site, true)];
        assert_eq!(kitchen_in(&ks, &folder, true).unwrap().name, "site");
        let other = d.path().join("other");
        assert_eq!(kitchen_in(&ks, other.to_str().unwrap(), false), None);
    }

    #[test]
    fn remote_add_uses_its_folder_swarm_without_reusing_a_local_project() {
        let rig = crate::bridge::tests::Rig::new();
        let local = open_named(&rig.bridge, "/work/chef", "Local").unwrap();
        let remote = open_named_on(&rig.bridge, "box", "/work/chef", "Remote").unwrap();
        assert_ne!(remote.id, local.id);
        assert_eq!(remote.kitchen.host, "box");
        assert_eq!(remote.kitchen.name, "chef");
        assert_eq!(
            open_named_on(&rig.bridge, "box", "/work/chef", "Again").unwrap(),
            remote
        );
        assert!(!rig
            .calls()
            .iter()
            .any(|call| call.first().is_some_and(|c| c == "open" || c == "close")));
    }

    #[test]
    fn adding_an_existing_folder_cannot_silently_reuse_a_remote_destination() {
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let plan = crate::storage::Plan {
            tasks: crate::storage::Tasks::Linear,
            ..Default::default()
        };
        let p = store
            .add_with_storage(
                store::new_id(),
                "Existing",
                "/work/chef",
                KitchenRef {
                    host: LOCAL.into(),
                    name: "chef".into(),
                },
                plan,
            )
            .unwrap();
        let changed: crate::storage::Setup = serde_json::from_str(
            r#"{"tasks":"linear","memories":"beads","chat":"jsonl","credentials":{"linear":"different","team":"OTHER"}}"#
        ).unwrap();
        for choice in [Default::default(), changed] {
            let err =
                open_with_storage(&rig.bridge, LOCAL, "/work/chef", "New", choice).unwrap_err();
            assert!(err.to_string().contains("storage is unchanged"));
        }
        assert_eq!(store.storage(&p.id).unwrap(), plan);
        assert_eq!(store.load_projects().unwrap().unwrap().len(), 1);
    }

    #[test]
    fn a_project_named_help_is_refused_before_anything_is_made_for_it() {
        let rig = crate::bridge::tests::Rig::new();
        let home = tempfile::tempdir().unwrap();
        let add = |folder: &str, name: &str| {
            super::add_project(
                &rig.bridge,
                home.path(),
                LOCAL,
                folder,
                name,
                Default::default(),
                false,
            )
        };
        // By its own name, or by its folder's when it is given none.
        for (folder, name, said) in [
            ("", "help", "help"),
            ("", "Help", "Help"),
            ("/work/chef", "help", "help"),
            ("/work/chef", "Help", "Help"),
            ("/work/help", "", "help"),
            ("/work/Help", " ", "Help"),
        ] {
            let e = add(folder, name).unwrap_err();
            assert_eq!(
                e.to_string(),
                format!("{said} is used by Yoke's Help: choose another name.")
            );
        }
        assert!(!home.path().join("Projects").exists());
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());

        let p = add("/work/chef", "helper").unwrap();
        for name in ["help", "Help"] {
            let e = super::edit_project(&rig.bridge, &p.id, name, None, None).unwrap_err();
            assert_eq!(
                e.to_string(),
                format!("{name} is used by Yoke's Help: choose another name.")
            );
        }

        // One already called Help opens from its folder, and its other details can change.
        let old = crate::store::Project {
            name: "Help".into(),
            ..p
        };
        let store = rig.bridge.store();
        store.save_projects(std::slice::from_ref(&old)).unwrap();
        assert_eq!(add("/work/chef", "Help").unwrap(), old);
        let p = super::edit_project(&rig.bridge, &old.id, "Help", Some("the desk"), None).unwrap();
        assert_eq!((p.name.as_str(), p.subtitle.as_str()), ("Help", "the desk"));
    }

    #[test]
    fn adding_a_folder_whose_kitchen_runs_reuses_it_once() {
        let rig = crate::bridge::tests::Rig::new();
        let p = open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        assert_eq!((p.name.as_str(), p.kitchen.name.as_str()), ("Chef", "chef"));
        assert_eq!(open_named(&rig.bridge, "/work/chef", "Again").unwrap(), p);
        assert_eq!(
            rig.bridge.store().load_projects().unwrap().unwrap().len(),
            1
        );
        assert!(matches!(
            open_named(&rig.bridge, "work/chef", ""),
            Err(crate::bridge::BridgeError::Invalid(_))
        ));
    }

    #[test]
    fn a_new_project_starts_with_keep_improving_on_and_adding_it_again_keeps_the_choice() {
        let rig = crate::bridge::tests::Rig::new();
        let p = open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        assert!(p.improving);
        assert!(rig.bridge.store().get_project(&p.id).unwrap().improving);
        rig.bridge.store().set_improving(&p.id, false).unwrap();
        let again = open_named(&rig.bridge, "/work/chef", "Again").unwrap();
        assert_eq!(again.id, p.id);
        assert!(!again.improving);
    }

    /// What a kitchen with `start-over` says to a plain open over a saved sous, and what any
    /// says when a change of its account or model wasn't finished.
    const REFUSALS: [&str; 2] = [
        "ERR_KITCHEN this kitchen's sous has a saved conversation, and kitchen open doesn't replace it. Run kitchen open --resume to go on with it, or kitchen start-over to start a new one and keep a record of the old one.",
        "ERR_KITCHEN the sous has a saved change of account or model; use kitchen open --resume",
    ];
    fn opens(rig: &crate::bridge::tests::Rig) -> Vec<String> {
        (rig.calls().iter())
            .filter(|c| c[0] == "open")
            .map(|c| c.join(" "))
            .collect()
    }
    /// `open` fails with `says` unless it is given `--resume`, which `resumed` answers.
    fn refusing(rig: &crate::bridge::tests::Rig, says: &str, resumed: &str, cwd: &str) {
        rig.kitchen_cases(&format!(
            r#"  open) case "$*" in *--resume*) {resumed} ;; *) echo {says} >&2; exit 1 ;; esac ;;
  ls) if [ -e "$(dirname "$0")/resumed" ]; then echo '{{"kitchens":[{{"id":"i7","name":"saved","cwd":"{cwd}","running":true}}]}}'; else echo '{{"kitchens":[{{"id":"i7","name":"saved","cwd":"{cwd}","running":false}}]}}'; fi ;;"#,
            says = crate::quote::sh_quote(says),
        ));
    }

    #[test]
    fn an_open_refusal_never_switches_to_another_command() {
        let mut calls = Vec::new();
        let out = open_swarm(|args| {
            calls.push(args.join(" "));
            Ok(crate::exec::Output {
                code: Some(1),
                stdout: String::new(),
                stderr: "sous has a saved conversation; kitchen open --resume".into(),
            })
        })
        .unwrap();
        assert!(!out.success());
        assert_eq!(calls, ["open --detach --no-wait"]);
    }

    #[test]
    fn starting_a_swarm_with_saved_agents_does_not_retry_an_unsafe_open() {
        for says in REFUSALS {
            let rig = crate::bridge::tests::Rig::new();
            let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
            refusing(&rig, says, "exit 99", &folder);
            let kitchen = rig.dir.path().join("kitchen");
            assert!(open_here(&rig.bridge, &kitchen, &folder, &[]).is_err());
            let saved = ensure_kitchen_on(&rig.bridge, "box", &folder).unwrap();
            assert!(!saved.running);
            assert_eq!(saved.id, "i7");
            assert_eq!(opens(&rig), ["open --detach --no-wait"]);
        }
    }

    thread_local! {
        /// A shorter wait for a start, for this test's thread alone.
        pub(super) static OPEN_WAIT: std::cell::Cell<Option<Duration>> = const { std::cell::Cell::new(None) };
    }

    /// A Mac whose `kitchen open` does `open` in a folder that has no swarm yet.
    fn opening(open: &str) -> (crate::bridge::tests::Rig, String) {
        let rig = crate::bridge::tests::Rig::new();
        rig.kitchen_cases(&format!(
            "  open) {open} ;;\n  ls) echo '{{\"kitchens\":[]}}' ;;"
        ));
        let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
        (rig, folder)
    }

    /// What a start says on this Mac, and on another one by itself and while adding a project.
    fn says(rig: &crate::bridge::tests::Rig, folder: &str) -> [crate::bridge::BridgeError; 3] {
        [
            open_here(&rig.bridge, &rig.dir.path().join("kitchen"), folder, &[]).unwrap_err(),
            ensure_kitchen_on(&rig.bridge, "box", folder).unwrap_err(),
            open_named_on(&rig.bridge, "box", folder, "Far").unwrap_err(),
        ]
    }

    #[test]
    fn a_swarm_that_doesnt_start_says_why_without_what_the_projects_script_printed() {
        let refused = |s: &str| crate::bridge::BridgeError::Refused(s.into());
        let (rig, folder) =
            opening("printf 'TOKEN=x\\nERR_KITCHEN no room for a sous\\nTOKEN=y\\n' >&2; exit 1");
        let there = refused("Could not start this project's swarm on its Mac: no room for a sous");
        assert_eq!(
            says(&rig, &folder),
            [
                refused("Could not start this project's swarm: no room for a sous"),
                there.clone(),
                there
            ]
        );
        // With no reason, or one that sends the person to a command.
        let mut without = vec!["TOKEN=x", "ERR_KITCHEN The sous did not start. Run `kitchen open --resume` from a terminal outside Rex."];
        without.extend(REFUSALS);
        for printed in without {
            let printed = crate::quote::sh_quote(printed);
            let (rig, folder) = opening(&format!("echo {printed} >&2; exit 1"));
            let there = refused("Could not start this project's swarm on its Mac. Check its folder and setup, then retry.");
            assert_eq!(
                says(&rig, &folder),
                [
                    refused("Could not start this project's swarm. Check its folder and setup, then retry."),
                    there.clone(),
                    there
                ]
            );
        }
    }

    #[test]
    fn a_swarm_not_confirmed_in_time_isnt_said_to_have_failed() {
        let slow = |then: &str| {
            crate::bridge::BridgeError::Refused(format!(
                "This project's swarm took too long to confirm and may still finish. {then}"
            ))
        };
        let check = slow("Check its status before retrying.");
        // Adding a folder that failed leaves no project to check.
        let again = "Wait a minute, then choose this folder again.";
        let all = [check.clone(), check, slow(again)];
        let (rig, folder) = opening(
            "echo 'Starting agents took too long to confirm and may still finish.' >&2; exit 1",
        );
        assert_eq!(says(&rig, &folder), all);
        // Nor is one Yoke itself stopped waiting for, and what was printed by then isn't in it.
        let (rig, folder) = opening("echo TOKEN=x >&2; exec sleep 30");
        OPEN_WAIT.set(Some(Duration::from_secs(3)));
        let said = says(&rig, &folder);
        OPEN_WAIT.set(None);
        assert_eq!(said, all);
        // Nor is one whose connection was lost after it was made.
        let (rig, folder) = opening(": > \"$(dirname \"$0\")/drop\"; echo TOKEN=x >&2");
        let (ssh, real) = (rig.dir.path().join("ssh"), rig.dir.path().join("real-ssh"));
        std::fs::rename(&ssh, &real).unwrap();
        let root = rig.dir.path().display();
        std::fs::write(
            &ssh,
            format!("#!/bin/sh\n'{root}/real-ssh' \"$@\"\nrc=$?\n[ -e '{root}/drop' ] || exit $rc\nrm '{root}/drop'\necho 'Connection to box closed by remote host.' >&2\nexit 255\n"),
        )
        .unwrap();
        std::fs::set_permissions(&ssh, std::fs::metadata(&real).unwrap().permissions()).unwrap();
        let there = ensure_kitchen_on(&rig.bridge, "box", &folder).unwrap_err();
        let add = open_named_on(&rig.bridge, "box", &folder, "Far").unwrap_err();
        assert_eq!([there, add], all[1..]);
    }

    #[test]
    fn a_start_ssh_never_delivered_isnt_said_to_be_slow() {
        for (why, ran) in [
            ("box: Connection to box closed by remote host.", true),
            ("box: client_loop: send disconnect: Broken pipe", true),
            (
                "box: ssh: connect to host box port 22: Connection refused",
                false,
            ),
            ("box: could not start: No such file or directory", false),
        ] {
            assert_eq!(crate::bridge::may_have_run("box", why), ran, "{why}");
        }
    }

    #[test]
    fn a_swarm_that_doesnt_start_gives_kitchens_own_reason() {
        let usage = "ERR_USAGE error: unexpected argument '--no-wait' found  Usage: kitchen open [OPTIONS] [NAME]  For more information, try '--help'.";
        let old = ": Kitchen, the swarm engine on MAC, is too old. Update it, then retry.";
        let sign_in = ": Claude's sign-in on MAC couldn't be checked. LOOK, then retry.";
        let no_more = ". Check its folder and setup, then retry.";
        for (printed, why) in [
            // Older than an argument Yoke gives it.
            (vec![usage], old),
            (vec!["the build may still finish", usage], old),
            // The last of two, whatever the project's script says about its own work.
            (
                vec![
                    "ERR_KITCHEN first",
                    "the build may still finish",
                    "ERR_KITCHEN no room",
                ],
                ": no room",
            ),
            (
                vec!["ERR_KITCHEN the kitchen was not opened or changed"],
                ": the kitchen was not opened or changed",
            ),
            (
                vec!["ERR_KITCHEN cannot read Claude login status; check claude auth status"],
                sign_in,
            ),
            (
                vec!["ERR_KITCHEN supervisor exited (exit status: 1); see /k/supervisor.log"],
                no_more,
            ),
            (
                vec!["ERR_KITCHEN eng1 is stuck; run kitchen clock-out eng1"],
                no_more,
            ),
            (
                vec!["ERR_KITCHEN eng1 is stuck; run `kitchen restart eng1`"],
                no_more,
            ),
        ] {
            let printed: Vec<_> = printed.into_iter().map(crate::quote::sh_quote).collect();
            let (rig, folder) =
                opening(&format!("printf '%s\\n' {} >&2; exit 1", printed.join(" ")));
            let said = |place: &str, mac: &str, look: &str| {
                let why = why.replace("MAC", mac).replace("LOOK", look);
                crate::bridge::BridgeError::Refused(format!(
                    "Could not start this project's swarm{place}{why}"
                ))
            };
            let there = said(
                " on its Mac",
                "box",
                "Check that Claude Code is signed in on that Mac",
            );
            assert_eq!(
                says(&rig, &folder),
                [
                    said("", "this Mac", "Look at it in Settings → Accounts"),
                    there.clone(),
                    there
                ],
                "{printed:?}"
            );
        }
    }

    #[test]
    fn a_swarm_just_started_is_looked_for_again_after_a_look_that_failed() {
        let busy = || crate::bridge::BridgeError::Failed("busy".into());
        let mut looks = 0;
        let found = once_started(|| {
            looks += 1;
            match looks {
                1 => Err(busy()),
                2 => Ok(None),
                _ => Ok(Some(KitchenInfo {
                    id: "i7".into(),
                    name: "app".into(),
                    cwd: None,
                    running: true,
                })),
            }
        });
        assert_eq!((found.unwrap().id.as_str(), looks), ("i7", 3));
        // Looks that are slow to fail don't add up.
        let mut looks = 0;
        let found = once_started(|| {
            looks += 1;
            std::thread::sleep(LISTED_TRIES * LISTED_PAUSE);
            Err(busy())
        });
        assert!(found.unwrap_err().to_string().contains("may still finish"));
        assert_eq!(looks, 1);
    }

    #[test]
    fn a_swarm_on_a_mac_nobody_is_logged_in_to_says_to_log_in_there() {
        use std::os::unix::fs::PermissionsExt;
        // With no desktop session, and with one that takes no job.
        let refused = "[ \"$1\" != bootstrap ] || { echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; }";
        for launchctl in ["exit 1", refused] {
            let (rig, folder) = opening("exit 1");
            for (tool, does) in [("uname", "echo Darwin"), ("launchctl", launchctl)] {
                let file = rig.dir.path().join(tool);
                std::fs::write(&file, format!("#!/bin/sh\n{does}\n")).unwrap();
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let [_, start, add] = says(&rig, &folder);
            let says = crate::bridge::BridgeError::Refused("Could not start this project's swarm on its Mac. Log in to the selected Mac's desktop as its SSH account, then retry.".into());
            assert_eq!([start, add], [says.clone(), says]);
        }
        // The person is at this Mac already.
        let (rig, folder) = opening("echo 'Bootstrap failed: 5' >&2; exit 1");
        let here =
            open_here(&rig.bridge, &rig.dir.path().join("kitchen"), &folder, &[]).unwrap_err();
        assert_eq!(
            here.to_string(),
            "Could not start this project's swarm. Check its folder and setup, then retry."
        );
    }

    #[test]
    fn adding_a_folder_with_saved_stopped_agents_attaches_them_for_safe_start() {
        for host in [LOCAL, "box"] {
            let rig = crate::bridge::tests::Rig::new();
            let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
            std::fs::write(rig.dir.path().join("uname"), "#!/bin/sh\necho Linux\n").unwrap();
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(
                    rig.dir.path().join("uname"),
                    std::fs::Permissions::from_mode(0o755),
                )
                .unwrap();
            }
            rig.kitchen_cases(&format!(r#"  ls) root=$(dirname "$0"); running=false; [ -e "$root/up" ] && running=true; printf '{{"operations":["resume-only","start-delivery"],"kitchens":[{{"id":"i7","name":"saved","cwd":"{folder}","running":%s}}]}}\n' "$running" ;;
  resume-only) : > "$(dirname "$0")/up"; echo '{{"code":"resumed","attempt":"a7"}}' ;;
  status) [ -e "$(dirname "$0")/up" ] || {{ echo 'ERR_KITCHEN supervisor unavailable: kitchen saved is not open; run kitchen open --resume' >&2; exit 1; }}; echo '{{"kitchen_id":"i7","agents":[{{"name":"sous","role":"sous","state":"idle","ready":true,"alive":true}}]}}' ;;
  start-delivery) echo '{{"code":"released"}}' ;;"#));
            let project = open_named_on(&rig.bridge, host, &folder, "Saved project").unwrap();
            assert_eq!(project.kitchen.name, "saved");
            assert!(crate::agents_start::offered(&rig.bridge, &project.id).unwrap());
            assert_eq!(
                crate::kitchen_revive::last_id(rig.bridge.store().dir(), &project.kitchen)
                    .as_deref(),
                Some("i7")
            );
            let stop = std::sync::Arc::new(crate::stop::Stop::load(rig.bridge.store().dir()));
            assert!(matches!(
                crate::agents_start::press(&rig.bridge, &stop, &project.id),
                crate::agents_start::Started::Up { .. }
            ));
            assert!(rig
                .calls()
                .iter()
                .any(|c| c == &["resume-only", "--kitchen-id", "i7"]));
            assert!(rig.calls().iter().all(|c| c[0] != "open"));
        }
    }

    #[test]
    fn attaching_a_namesake_never_replaces_an_existing_projects_saved_identity() {
        for host in [LOCAL, "box"] {
            let rig = crate::bridge::tests::Rig::new();
            let first = rig.project(host, "app", "/work/first");
            crate::kitchen_revive::keep_id(rig.bridge.store().dir(), &first.kitchen, "i1").unwrap();
            let folder = rig.dir.path().join("second");
            std::fs::create_dir(&folder).unwrap();
            let folder = folder.display().to_string();
            rig.kitchen_cases(&format!(r#"  ls) echo '{{"kitchens":[{{"id":"i2","name":"app","cwd":"{folder}","running":false}}]}}' ;;
  status) echo 'ERR_KITCHEN supervisor unavailable: kitchen app is not open; run kitchen open --resume' >&2; exit 1 ;;"#));
            let error = open_named_on(&rig.bridge, host, &folder, "Second").unwrap_err();
            assert!(error.to_string().contains("same name"), "{error}");
            assert_eq!(
                crate::kitchen_revive::last_id(rig.bridge.store().dir(), &first.kitchen).as_deref(),
                Some("i1")
            );
            assert_eq!(
                rig.bridge.store().load_projects().unwrap().unwrap().len(),
                1
            );
        }
    }

    #[test]
    fn adding_an_ambiguous_folder_says_why_retry_cannot_choose_its_agents() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().display().to_string();
        rig.kitchen_cases(&format!(r#"  ls) echo '{{"kitchens":[{{"id":"i1","name":"one","cwd":"{folder}","running":true}},{{"id":"i2","name":"two","cwd":"{folder}","running":true}}]}}' ;;"#));
        let error = open_named_on(&rig.bridge, LOCAL, &folder, "Ambiguous").unwrap_err();
        assert!(matches!(&error, crate::bridge::BridgeError::Refused(_)));
        assert!(error.to_string().contains("more than one swarm"));
        assert!(rig.calls().iter().all(|c| c[0] != "open"));
    }

    #[test]
    fn adding_a_folder_ignores_one_or_two_closed_swarm_entries() {
        for count in [1, 2] {
            let rig = crate::bridge::tests::Rig::new();
            let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
            let old: Vec<_> = (0..count).map(|n| serde_json::json!({"id":format!("old{n}"),"name":format!("closed{n}"),"cwd":folder,"running":false})).collect();
            let on = serde_json::json!({"kitchens":[{"id":"fresh","name":"fresh","cwd":folder,"running":true}]}).to_string();
            let off = serde_json::json!({"kitchens":old}).to_string();
            rig.kitchen_cases(&format!(r#"  ls) if [ -e "$(dirname "$0")/fresh" ]; then echo '{on}'; else echo '{off}'; fi ;;
  status) echo 'ERR_KITCHEN supervisor unavailable: kitchen closed is not open; run kitchen open' >&2; exit 1 ;;
  open) : > "$(dirname "$0")/fresh" ;;"#));
            let project = open_named_on(&rig.bridge, "box", &folder, "Fresh").unwrap();
            assert_eq!(project.kitchen.name, "fresh");
            assert_eq!(rig.calls().iter().filter(|c| c[0] == "open").count(), 1);
            assert!(rig.calls().iter().all(|c| c[0] != "resume-only"));
        }
    }

    /// Runs the test `name` again in a home of its own, as a start on this Mac trusts the folder in
    /// `~/.claude.json`. False in that second run, which does the checks.
    fn ran_in_its_own_home(name: &str) -> bool {
        const HOME: &str = "YOKE_TEST_OWN_HOME";
        if std::env::var_os(HOME).is_some() {
            return false;
        }
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".local/bin")).unwrap();
        for tool in ["claude", "tmux"] {
            std::fs::write(home.path().join(".local/bin").join(tool), "").unwrap();
        }
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &format!("setup::tests::{name}"), "--nocapture"])
            .env("HOME", home.path())
            .env(HOME, "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && said.contains("1 passed"),
            "{said}{}",
            String::from_utf8_lossy(&out.stderr)
        );
        true
    }

    #[test]
    fn a_swarm_started_on_this_mac_that_cant_be_listed_may_still_finish() {
        if ran_in_its_own_home("a_swarm_started_on_this_mac_that_cant_be_listed_may_still_finish") {
            return;
        }
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
        rig.kitchen_cases(
            "  open) : > \"$(dirname \"$0\")/up\" ;;\n  ls) [ ! -e \"$(dirname \"$0\")/up\" ] || exit 1; echo '{\"kitchens\":[]}' ;;",
        );
        let e = ensure_kitchen_on(&rig.bridge, LOCAL, &folder).unwrap_err();
        assert_eq!(e, slow_start());
        assert_eq!(opens(&rig).len(), 1);
    }

    #[test]
    fn agents_a_newer_kitchen_saved_are_left_alone_and_the_person_is_told() {
        if ran_in_its_own_home("agents_a_newer_kitchen_saved_are_left_alone_and_the_person_is_told")
        {
            return;
        }
        // What Kitchen 0.1.0-39 printed and logged for agents saved in format 16.
        let newer = "UNSUPPORTED: state file /k/state.json uses kitchen format version 16, but this kitchen reads up to version 8; run kitchen update so every kitchen binary is current";
        for (host, mac) in [(LOCAL, "this Mac"), ("box", "box")] {
            for (why, known) in [(newer, true), ("Claude is not logged in", false)] {
                let rig = crate::bridge::tests::Rig::new();
                let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
                rig.kitchen_cases(&format!(r#"  ls) echo '{{"kitchens":[{{"id":"i7","name":"saved","cwd":"{folder}","running":false}}]}}' ;;
  status) echo 'ERR_KITCHEN supervisor unavailable: kitchen saved is not open; run kitchen open in {folder}' >&2; exit 1 ;;
  open) echo 'ERR_KITCHEN {why}' >> '{folder}/supervisor.log'; echo 'ERR_KITCHEN supervisor exited (exit status: 1); see {folder}/supervisor.log' >&2; exit 1 ;;"#));
                let says = format!("This folder's agents use a newer version of the software that runs them, and Yoke can't work with that version on {mac} yet. No agents were started or changed. File a ticket from Help.");
                let told = |e: crate::bridge::BridgeError| {
                    assert_eq!(e.to_string() == says, known, "{host}: {e}");
                };
                told(open_named_on(&rig.bridge, host, &folder, "Saved").unwrap_err());
                assert!(rig.bridge.store().load_projects().unwrap().is_none());
                // One already in Yoke: asked for by hand, then by Yoke's own pass.
                let mut p = rig.project(host, "", &folder);
                told(crate::team::give_own_team(&rig.bridge, &p.id).unwrap_err());
                let note = crate::team::prepare_swarms(&rig.bridge, &|| true).unwrap();
                let note = note.message.unwrap();
                assert_eq!(note == format!("{}: {says}", p.name), known, "{note}");
                p = rig.bridge.store().get_project(&p.id).unwrap();
                assert_eq!(p.kitchen.name, "");
                assert_eq!(opens(&rig), ["open --detach --no-wait"; 3]);
                let ran = |c: &Vec<String>| ["ls", "status", "open"].contains(&c[0].as_str());
                assert!(rig.calls().iter().all(ran), "{:?}", rig.calls());
            }
        }
    }

    #[test]
    fn a_running_swarm_is_preferred_over_a_stopped_one_in_the_same_folder() {
        for host in [LOCAL, "box"] {
            let rig = crate::bridge::tests::Rig::new();
            let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
            rig.kitchen_cases(&format!(r#"  ls) echo '{{"kitchens":[{{"id":"old","name":"old","cwd":"{folder}","running":false}},{{"id":"live","name":"live","cwd":"{folder}","running":true}}]}}' ;;"#));
            let kitchen = ensure_kitchen_on(&rig.bridge, host, &folder).unwrap();
            assert_eq!(kitchen.id, "live");
        }
    }

    #[test]
    fn a_refused_start_is_not_retried_and_sends_nobody_to_a_command() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().canonicalize().unwrap().display().to_string();
        let kitchen = rig.dir.path().join("kitchen");
        let lost = "echo 'ERR_KITCHEN its transcript file is missing' >&2; exit 1";
        refusing(&rig, REFUSALS[0], lost, &folder);
        let e = open_here(&rig.bridge, &kitchen, &folder, &[])
            .unwrap_err()
            .to_string();
        assert!(!e.contains("kitchen open"), "{e}");
        assert_eq!(opens(&rig).len(), 1);

        let rex = "ERR_KITCHEN The sous did not start. Run `kitchen open --resume` from a terminal outside Rex.";
        refusing(&rig, rex, ":", &folder);
        let e = open_here(&rig.bridge, &kitchen, &folder, &[])
            .unwrap_err()
            .to_string();
        assert!(!e.contains("kitchen open"), "{e}");
        assert_eq!(opens(&rig).len(), 2);
    }

    #[test]
    fn a_kitchen_not_listed_yet_is_looked_for_again() {
        let mut n = 0;
        let found = until_listed(5, Duration::ZERO, || {
            n += 1;
            Ok((n == 3).then_some("k"))
        });
        assert_eq!((found.unwrap(), n), (Some("k"), 3));
        let mut n = 0;
        let none = until_listed(4, Duration::ZERO, || {
            n += 1;
            Ok(None::<()>)
        });
        assert_eq!((none.unwrap(), n), (None, 4));
    }

    #[test]
    fn trust_never_widens_to_home_or_above_or_a_stray_git() {
        let d = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(d.path()).unwrap().join("me");
        let foo = home.join("projects/foo");
        std::fs::create_dir_all(&foo).unwrap();
        // A dotfiles repo at ~/.git.
        std::fs::create_dir_all(home.join(".git")).unwrap();
        std::fs::write(home.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        assert_eq!(trust_keys_in(&foo, &home), vec![foo.clone()]);
        // A repo above home.
        std::fs::rename(home.join(".git"), d.path().join(".git")).unwrap();
        assert_eq!(trust_keys_in(&foo, &home), vec![foo.clone()]);
        // A `.git` that isn't a repo.
        let bar = home.join("projects/bar");
        std::fs::create_dir_all(bar.join("x")).unwrap();
        std::fs::create_dir_all(bar.join(".git")).unwrap();
        assert_eq!(trust_keys_in(&bar.join("x"), &home), vec![bar.join("x")]);
    }

    #[test]
    fn a_folder_inside_a_repo_trusts_the_main_checkouts_root_too() {
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap().join("repo");
        std::fs::create_dir_all(root.join(".git/worktrees/wt")).unwrap();
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        // A linked worktree, laid out as `git worktree add` leaves it.
        let wt = root.parent().unwrap().join("wt");
        std::fs::create_dir_all(wt.join("sub")).unwrap();
        std::fs::write(
            wt.join(".git"),
            format!("gitdir: {}\n", root.join(".git/worktrees/wt").display()),
        )
        .unwrap();
        std::fs::write(root.join(".git/worktrees/wt/commondir"), "../..\n").unwrap();
        // Through a link the real path is what Claude reads.
        let link = root.parent().unwrap().join("link");
        std::os::unix::fs::symlink(root.join("sub"), &link).unwrap();
        assert_eq!(trust_keys(&root), vec![root.clone()]);
        assert_eq!(
            trust_keys(&root.join("sub")),
            vec![root.join("sub"), root.clone()]
        );
        assert_eq!(trust_keys(&link), vec![root.join("sub"), root.clone()]);
        assert_eq!(
            trust_keys(&wt.join("sub")),
            vec![wt.join("sub"), root.clone()]
        );
        assert_eq!(
            trust_keys(&d.path().join("missing")),
            vec![d.path().join("missing")]
        );
    }

    #[test]
    fn claudes_first_run_screens_are_answered_and_the_rest_kept() {
        let mut c = serde_json::json!({"oauthAccount": {"x": 1}, "projects": {"/other": {"allowedTools": ["a"]}}});
        assert!(trust(&mut c, "/work/app"));
        assert_eq!(c["hasCompletedOnboarding"], true);
        assert_eq!(c["projects"]["/work/app"]["hasTrustDialogAccepted"], true);
        assert_eq!(c["projects"]["/other"]["allowedTools"][0], "a");
        assert_eq!(c["oauthAccount"]["x"], 1);
        assert!(
            !trust(&mut c, "/work/app"),
            "nothing to change the second time"
        );
    }
}
