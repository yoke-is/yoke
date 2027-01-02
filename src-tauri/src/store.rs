//! Plain-JSON state in app support: `config.json` (tool paths, user name) and
//! `projects.json` (the sidebar). An optional `seed.json` there supplies the
//! first-run projects.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};

pub const LOCAL: &str = "local";

/// Before a swarm's id in `KitchenRef::name`, it selects that swarm by the runtime's id alone
/// (`--kitchen-id`), never by a name that another swarm could take.
pub const BY_KITCHEN_ID: &str = "kitchen-id:";

/// Before a project's id in `KitchenRef::name`, it says the project was made without agents, so it
/// has no swarm until the person starts one. An empty name means its swarm is still to be found.
const NO_SWARM: &str = "no-swarm:";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct KitchenRef {
    /// `"local"` or an ssh host (e.g. a Tailscale name).
    pub host: String,
    /// Kitchen name or id; empty means "discover on this host".
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Project {
    pub id: String,
    pub name: String,
    /// Absolute path on the kitchen's host.
    pub folder: String,
    pub kitchen: KitchenRef,
    /// What the human calls this project's chief of staff (e.g. "AD"); also its
    /// @-mention handle. Empty: none set.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub chief: String,
    /// The sidebar's second line. Empty: the kitchen's place is shown.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub subtitle: String,
    /// Shown as a remote agent (another Mac's agent) rather than a project:
    /// the human's choice; unset, the window decides from the host and folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_agent: Option<bool>,
    /// Keep improving: every ticket ends with a retro, and an improver cook works the
    /// retro beads it files.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub improving: bool,
}

/// The split of agents across projects that earlier versions kept, as much of it as is still
/// read.
#[derive(Default, Deserialize)]
struct OldSplit {
    #[serde(default)]
    shares: BTreeMap<String, u32>,
    #[serde(default)]
    agents: Option<u32>,
}

impl OldSplit {
    /// The projects whose Concierge was told of a share: none with a single project, and a
    /// share above 0% only once the person had typed a total.
    fn told(self) -> impl Iterator<Item = String> {
        let several = self.shares.len() > 1;
        let total = self.agents.is_some();
        self.shares
            .into_iter()
            .filter(move |(_, share)| several && (*share == 0 || total))
            .map(|(id, _)| id)
    }
}

impl KitchenRef {
    /// What project `project` on this Mac has when it was made without agents.
    pub fn no_swarm(project: &str) -> Self {
        Self {
            host: LOCAL.into(),
            name: format!("{NO_SWARM}{project}"),
        }
    }

    pub fn is_no_swarm(&self) -> bool {
        self.name.starts_with(NO_SWARM)
    }

    /// Whether it names a swarm.
    pub fn is_named(&self) -> bool {
        !self.name.is_empty() && !self.is_no_swarm()
    }
}

/// The project whose lead is the Concierge of all of them: the first that has agents.
pub fn concierge_of(projects: &[Project]) -> Option<&Project> {
    projects.iter().find(|p| !p.without_agents())
}

impl Project {
    /// Whether its people use it without a swarm of its own (`KitchenRef::no_swarm`).
    pub fn without_agents(&self) -> bool {
        self.kitchen.is_no_swarm()
    }

    pub fn is_local(&self) -> bool {
        self.kitchen.host == LOCAL
    }

    /// Whether the window shows it as another Mac's agents rather than a project (`isRemoteAgent`
    /// in `src/logic.ts`): unless the person chose, one whose folder is a Plow agent's home is.
    pub fn is_remote_agent(&self) -> bool {
        let home = || {
            let mut path = self.folder.trim_end_matches('/').rsplit('/');
            path.next().is_some_and(|name| !name.is_empty())
                && path.next() == Some("agents")
                && path.next() == Some("Plow")
                && path.next().is_some()
        };
        !self.is_local() && self.remote_agent.unwrap_or_else(home)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ToolPaths {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kitchen: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<String>,
}

impl ToolPaths {
    pub fn get(&self, tool: &str) -> Option<&str> {
        match tool {
            "kitchen" => self.kitchen.as_deref(),
            "bd" => self.bd.as_deref(),
            "plow" => self.plow.as_deref(),
            "ssh" => self.ssh.as_deref(),
            _ => None,
        }
    }

    pub fn set(&mut self, tool: &str, path: Option<String>) {
        match tool {
            "kitchen" => self.kitchen = path,
            "bd" => self.bd = path,
            "plow" => self.plow = path,
            "ssh" => self.ssh = path,
            _ => {}
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Config {
    #[serde(default)]
    pub user_name: String,
    /// Tool paths on this Mac (resolved at startup, editable).
    #[serde(default)]
    pub tools: ToolPaths,
    /// Tool paths per remote host.
    #[serde(default)]
    pub remote_tools: BTreeMap<String, ToolPaths>,
    /// Successful .local addresses keep the original known_hosts lookup name.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ssh_host_key_aliases: BTreeMap<String, String>,
    /// Off switch for automatic update checks (on by default).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_auto_update: bool,
    /// Credit-based AI is on by default; this preference survives an empty balance.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_ai_enabled: bool,
    /// Allow proactive reviews for projects with Keep improving enabled.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub backlog_sweep: bool,
    /// Allow the hourly lead audit of the Concierge's answers to the host (off by default).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lead_audit: bool,
    /// Off switch for counting this Mac's agent sessions on the Shipped chart (on by default).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_agent_sessions: bool,
    /// Allow looking through this Mac's agent conversations for the commits of the projects' pull
    /// requests, once an hour (off by default).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub commit_sessions: bool,
    /// Allow the same look on the person's other Macs with agents, over SSH (off by default).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub commit_sessions_others: bool,
    /// Whether prepared replies may go to the natural-voice provider, once the person has chosen.
    /// Until then it is off, except for an account the relay turns it on for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub natural_speech: Option<bool>,
    /// Escape hatch for the check of tasks that need the person, which is on by default. Replies
    /// aren't checked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_reply_review: bool,
    /// Project id to the existing cook the owner picked to handle incoming chat.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub front_desks: BTreeMap<String, String>,
    /// Projects whose chat may be sent to Sparkle for the Memory view (off unless listed).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sparkle_projects: Vec<String>,
    /// Of those, the projects whose agents' conversations may go too. Ticking a project in
    /// Settings allows both; one ticked before agents' conversations were sent stays out of
    /// this list until the host allows it in Memory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sparkle_agent_projects: Vec<String>,
    /// Of those, the projects whose agents' terminal-session transcripts may go too. Ticking a
    /// project in Settings allows them; one ticked before they were named stays out of this
    /// list until the host allows it in Memory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sparkle_transcript_projects: Vec<String>,
    /// The swarm runtime's ids of the swarms whose lead was handed the host's iMessage: its
    /// terminal session holds it, so no session of theirs goes to Sparkle for any project in them,
    /// one that joins later included, whatever the lists above say. An id, not how a project
    /// spells its swarm, which can name its Mac and the swarm several ways and change with a
    /// rename. Never cleared, since nothing here tells when that session is gone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub imessage_swarms: Vec<String>,
    /// The 1Password account and vault `.env` backups go to; none until the person picks one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub onepassword: Option<crate::onepassword::Choice>,
    /// The percent of an account's limit at which the watcher moves its running agents to
    /// another of the person's accounts; 0 is off, and unset is the default (90).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub switch_at: Option<u8>,
    /// Whether the watcher moves agents paused on a limit to another of the person's accounts.
    /// Off by default: a move can start their queued tickets again, which may be stale.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub move_paused: bool,
    /// Whether this Mac's Claude Code and Codex token use goes to the Builder Index. Off unless
    /// the person turns it on in Settings → Integrations.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub builder_index: bool,
    /// The Builder Index username reports are filed under; its API key is in the Keychain
    /// ([`crate::builder_index`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_index_username: Option<String>,
    /// When the person consented to reporting: the moment the switch was on with both the
    /// username and the key set by their own action. Cleared when the switch is turned off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_index_consented_at: Option<i64>,
    /// Which disclosure that consent was given under ([`crate::builder_index::CONSENT_TERMS`]):
    /// `None`, for consent saved before this was recorded, is the one that said each report
    /// covers the last 7 days. Cleared with the consent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_index_consent_terms: Option<u32>,
    /// This Mac's id at the Builder Index for the saved username, pinned once derived so the
    /// days it already reported keep merging; cleared with the username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_index_client_id: Option<String>,
    /// The id whose one-time backfill of the last 180 days the Builder Index stored; until it
    /// matches the pinned id, each report covers those 180 days instead of the last week.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder_index_backfilled: Option<String>,
}

impl Config {
    /// The switch threshold in percent, or `None` when the host turned it off. One Settings
    /// doesn't offer (a hand-edited file) counts as unset, so Settings shows what is in force.
    pub fn switch_at(&self) -> Option<u8> {
        use crate::limit_move::{SWITCH_AT_CHOICES, SWITCH_AT_DEFAULT};
        match self.switch_at.filter(|p| SWITCH_AT_CHOICES.contains(p)) {
            None => Some(SWITCH_AT_DEFAULT),
            Some(0) => None,
            Some(p) => Some(p),
        }
    }

    /// Tick or untick a project's Memory: ticking sends its chat, its agents' conversations and
    /// their terminal-session transcripts.
    pub fn set_sparkle(&mut self, project: &str, on: bool) {
        self.sparkle_projects.retain(|p| p != project);
        self.sparkle_agent_projects.retain(|p| p != project);
        self.sparkle_transcript_projects.retain(|p| p != project);
        if on {
            self.sparkle_projects.push(project.to_string());
            self.sparkle_agent_projects.push(project.to_string());
            self.sparkle_transcript_projects.push(project.to_string());
        }
    }

    /// Whether a ticked project, in the swarm the runtime knows by `swarm` (its ids), still waits
    /// for the host to allow its agents' terminal-session transcripts: never one whose sessions
    /// can't go.
    pub fn sparkle_transcripts_pending(&self, project: &str, swarm: &[String]) -> bool {
        self.sparkle_transcripts_unasked(project) && self.swarm_unheld(swarm)
    }

    /// Whether the host allowed a project's agents' terminal-session transcripts: ticked, and
    /// allowed by ticking or by the host's yes in Memory. What its swarm's lead was handed is
    /// `sparkle_transcripts_allowed`'s to check, after this.
    pub fn sparkle_transcripts_chosen(&self, project: &str) -> bool {
        self.sparkle_projects.iter().any(|p| p == project)
            && self
                .sparkle_transcript_projects
                .iter()
                .any(|p| p == project)
    }

    /// Whether a ticked project waits for the host's yes to its agents' terminal-session
    /// transcripts, before asking whether its sessions could go at all.
    pub fn sparkle_transcripts_unasked(&self, project: &str) -> bool {
        self.sparkle_projects.iter().any(|p| p == project)
            && !self
                .sparkle_transcript_projects
                .iter()
                .any(|p| p == project)
    }

    /// Whether the terminal-session transcripts of a project's agents, in the swarm the runtime
    /// knows by `swarm` (its ids), may go to Sparkle: ticked, allowed by ticking or by the host's
    /// yes in Memory, and no lead of that swarm was handed the host's iMessage. No ids, a swarm
    /// that couldn't be found, never goes. `KitchenBridge::sparkle_transcripts_allowed` finds
    /// them.
    pub fn sparkle_transcripts_allowed(&self, project: &str, swarm: &[String]) -> bool {
        self.sparkle_transcripts_chosen(project) && self.swarm_unheld(swarm)
    }

    /// Whether `swarm` (its ids) was found and none of them was handed the host's iMessage.
    fn swarm_unheld(&self, swarm: &[String]) -> bool {
        !swarm.is_empty() && !swarm.iter().any(|id| self.imessage_swarms.contains(id))
    }

    /// Note that the lead of the swarm the runtime knows by `swarm` (its ids) is about to be
    /// handed the host's iMessage. False when it already was.
    pub fn hold_imessage_swarm(&mut self, swarm: &[String]) -> bool {
        let before = self.imessage_swarms.len();
        for id in swarm {
            if !self.imessage_swarms.contains(id) {
                self.imessage_swarms.push(id.clone());
            }
        }
        self.imessage_swarms.len() > before
    }

    /// Whether a ticked project still waits for the host to allow its agents' conversations.
    pub fn sparkle_agents_pending(&self, project: &str) -> bool {
        self.sparkle_projects.iter().any(|p| p == project)
            && !self.sparkle_agent_projects.iter().any(|p| p == project)
    }

    /// What Memory may send for `project`, and whether it still has to ask: while the host
    /// hasn't allowed agents' conversations with each other, its chat without them.
    pub fn sparkle_events(
        &self,
        project: &str,
        events: Vec<crate::chat::Event>,
    ) -> (Vec<crate::chat::Event>, bool) {
        if self.sparkle_agents_pending(project) {
            (crate::sparkle::without_agent_chat(events), true)
        } else {
            (events, false)
        }
    }

    /// Let a ticked project's agents' conversations and terminal-session transcripts go to
    /// Sparkle too: Memory's one question names both. False when the project isn't ticked, so
    /// an unticked one can't be allowed through this.
    pub fn allow_sparkle_agents(&mut self, project: &str) -> bool {
        if !self.sparkle_projects.iter().any(|p| p == project) {
            return false;
        }
        for list in [
            &mut self.sparkle_agent_projects,
            &mut self.sparkle_transcript_projects,
        ] {
            if !list.iter().any(|p| p == project) {
                list.push(project.to_string());
            }
        }
        true
    }
}

/// What Yoke did to a project on the person's behalf, kept so it can be undone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    /// Added with its own kitchen. Undo forgets the project; its folder, kitchen and
    /// beads stay.
    Added,
    /// Moved off a shared kitchen to its own. Undo points it back at `before`.
    OwnTeam,
    /// Wrote a one-line CLAUDE.md pointing at the folder's AGENTS.md. Undo deletes it while it
    /// still holds just that line; `after` is the project's kitchen then, which Undo doesn't need.
    ClaudePointer,
    /// Removed the Codex hooks file `bd init` wrote. Undo puts it back, and Yoke then leaves it.
    CodexHooks,
}

impl ActionKind {
    /// Whether it changed one file in the folder, so it only holds the project's Undo while open:
    /// undone or closed, it gives an earlier action its Undo back.
    pub fn one_file(&self) -> bool {
        matches!(self, Self::ClaudePointer | Self::CodexHooks)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectAction {
    pub id: String,
    /// Milliseconds since the epoch.
    pub at: u64,
    /// The project's id.
    pub project: String,
    pub kind: ActionKind,
    /// What was done, as the person reads it.
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<KitchenRef>,
    pub after: KitchenRef,
    /// The file the action wrote or removed, for one that did; Undo acts on this path only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default)]
    pub undone: bool,
    /// The person closed its Undo with Done; it stays in the log.
    #[serde(default)]
    pub dismissed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ActionsFile {
    actions: Vec<ProjectAction>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProjectsFile {
    projects: Vec<Project>,
    // The provider change and its log entry are one atomic projects.json write.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    tracker_changes: BTreeMap<String, Vec<TrackerChange>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    storage: BTreeMap<String, crate::storage::Plan>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    repo_history: BTreeMap<String, Vec<crate::registry::Change>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    preview_cleanup: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TrackerChange {
    at: u64,
    from: crate::storage::Tasks,
    to: crate::storage::Tasks,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SeedProject {
    pub name: String,
    #[serde(default)]
    pub folder: String,
    pub kitchen: KitchenRef,
    #[serde(default)]
    pub chief: String,
}

#[derive(Debug, Clone, Deserialize)]
struct SeedFile {
    projects: Vec<SeedProject>,
}

type Told = Box<dyn Fn(&str) + Send + Sync>;

pub struct Store {
    dir: PathBuf,
    /// Serializes read-modify-write of the files; commands run on many threads.
    lock: Mutex<()>,
    /// Only memory mutations for the same project wait for a slow provider.
    memory_writes: Mutex<BTreeMap<String, std::sync::Arc<Mutex<()>>>>,
    /// Told a project's id once its log of actions changes.
    on_action: OnceLock<Told>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Store {
            dir,
            lock: Mutex::new(()),
            memory_writes: Default::default(),
            on_action: OnceLock::new(),
        }
    }

    /// Call `tell` with a project's id each time an action on it is logged, undone or closed. Set
    /// once, by the app.
    pub fn on_action(&self, tell: impl Fn(&str) + Send + Sync + 'static) {
        drop(self.on_action.set(Box::new(tell)));
    }

    /// Hold this across a load-change-save of `projects.json`.
    pub fn lock(&self) -> MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether some caller holds [`Store::lock`] now.
    #[cfg(test)]
    pub(crate) fn is_locked(&self) -> bool {
        matches!(
            self.lock.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        )
    }

    /// `~/Library/Application Support/is.yoke.app` (`.dev` in a dev build).
    /// App support, or `YOKE_DATA_DIR` when set, so a second instance (a guest
    /// beside a host on one Mac) keeps its own projects, threads and rooms.
    pub fn default_dir() -> PathBuf {
        data_dir(std::env::var_os("YOKE_DATA_DIR"), tauri::is_dev(), &home())
    }

    /// The installed app's folder even from a dev build (or `YOKE_DATA_DIR`), for
    /// the command-line checks that act on the app's own projects and threads.
    pub fn app_dir() -> PathBuf {
        data_dir(std::env::var_os("YOKE_DATA_DIR"), false, &home())
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub fn load_config(&self) -> io::Result<Config> {
        Ok(read_json(&self.path("config.json"))?.unwrap_or_default())
    }

    /// Like `load_config`, but an unreadable file is moved aside to
    /// `config.json.<time>.bad` (kept for the user) and defaults are used.
    pub fn load_config_or_reset(&self) -> io::Result<Config> {
        match self.load_config() {
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                let p = self.path("config.json");
                let stamp = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let bad = p.with_extension(format!("json.{stamp}.bad"));
                eprintln!("yoke: {e}; moved aside to {}", bad.display());
                fs::rename(&p, bad)?;
                Ok(Config::default())
            }
            other => other,
        }
    }

    pub fn save_config(&self, c: &Config) -> io::Result<()> {
        write_json(&self.path("config.json"), c)
    }

    /// The host's guidelines for every Concierge, as they wrote them; empty when none.
    pub fn guidelines(&self) -> io::Result<String> {
        match fs::read(self.path("guidelines.md")) {
            Ok(b) => Ok(String::from_utf8_lossy(&b).into_owned()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(e),
        }
    }

    /// The guidelines, or empty when the file can't be read: a hand edit gone wrong mustn't
    /// break Settings or sending.
    pub fn guidelines_or_empty(&self) -> String {
        self.guidelines().unwrap_or_else(|e| {
            eprintln!("yoke: guidelines.md unreadable, sending without it: {e}");
            String::new()
        })
    }

    pub fn set_guidelines(&self, text: &str) -> io::Result<()> {
        let path = self.path("guidelines.md");
        fs::create_dir_all(&self.dir)?;
        let tmp = path.with_extension("md.tmp");
        fs::write(&tmp, text.trim().to_string() + "\n")?;
        fs::rename(tmp, path)
    }

    /// The projects whose Concierge earlier versions told a share of agents. Their two files are only read: an
    /// older Yoke opened again still finds them.
    pub(crate) fn projects_once_shared(&self) -> BTreeSet<String> {
        ["allocation.json", "allocation-announced.json"]
            .iter()
            .filter_map(|f| read_json::<OldSplit>(&self.path(f)).ok().flatten())
            .flat_map(OldSplit::told)
            .collect()
    }

    /// The projects whose Concierge has been told that shares of agents are gone.
    pub(crate) fn told_shares_gone(&self) -> io::Result<BTreeSet<String>> {
        Ok(read_json(&self.path("shares-gone.json"))?.unwrap_or_default())
    }

    pub(crate) fn set_told_shares_gone(&self, told: &BTreeSet<String>) -> io::Result<()> {
        write_json(&self.path("shares-gone.json"), told)
    }

    fn load_projects_file(&self) -> io::Result<Option<ProjectsFile>> {
        read_json(&self.path("projects.json"))
    }

    fn save_projects_file(&self, file: &ProjectsFile) -> io::Result<()> {
        write_json(&self.path("projects.json"), file)
    }

    /// `None` until the first save: that is the first-run signal.
    pub fn load_projects(&self) -> io::Result<Option<Vec<Project>>> {
        Ok(self.load_projects_file()?.map(|file| file.projects))
    }

    /// Preserve pending preview cleanup when replacing the project list.
    /// The caller holds `Store::lock` across reading and saving the list.
    pub fn save_projects(&self, projects: &[Project]) -> io::Result<()> {
        let mut file = self.load_projects_file()?.unwrap_or_default();
        file.projects = projects.to_vec();
        self.save_projects_file(&file)
    }

    pub fn load_seed(&self) -> io::Result<Option<Vec<SeedProject>>> {
        Ok(read_json::<SeedFile>(&self.path("seed.json"))?.map(|f| f.projects))
    }

    pub fn add_project(
        &self,
        name: &str,
        folder: &str,
        kitchen: KitchenRef,
    ) -> io::Result<Project> {
        self.add_with_storage(new_id(), name, folder, kitchen, Default::default())
    }

    pub(crate) fn storage_plans(&self) -> io::Result<BTreeMap<String, crate::storage::Plan>> {
        Ok(self.load_projects_file()?.unwrap_or_default().storage)
    }

    pub(crate) fn storage(&self, id: &str) -> io::Result<crate::storage::Plan> {
        Ok(self
            .load_projects_file()?
            .and_then(|f| f.storage.get(id).copied())
            .unwrap_or_default())
    }

    fn memory_lock(&self, id: &str) -> std::sync::Arc<Mutex<()>> {
        self.memory_writes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id.to_owned())
            .or_default()
            .clone()
    }

    /// Hold from the first read through the last write, including provider changes.
    /// Never hold the projects file lock across a provider request.
    pub(crate) fn with_memory<T>(
        &self,
        id: &str,
        expected: crate::storage::Memories,
        work: impl FnOnce() -> crate::bridge::Result<T>,
    ) -> crate::bridge::Result<T> {
        let lock = self.memory_lock(id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        // A missing plan defaults to Beads only while the project still exists.
        self.get_project(id)?;
        if self.storage(id)?.memories != expected {
            return Err(crate::bridge::BridgeError::Refused(
                "Memory storage changed. Reopen the project before editing.".into(),
            ));
        }
        work()
    }

    pub(crate) fn change_storage(
        &self,
        id: &str,
        select: impl FnOnce(crate::storage::Plan) -> crate::bridge::Result<crate::storage::Plan>,
        apply: impl FnOnce(
            crate::storage::Plan,
            &dyn Fn() -> io::Result<()>,
        ) -> crate::bridge::Result<()>,
    ) -> crate::bridge::Result<()> {
        let _guard = self.lock();
        let mut file = self.load_projects_file()?.unwrap_or_default();
        if !file.projects.iter().any(|p| p.id == id) {
            return Err(not_found(id).into());
        }
        let old = file.storage.get(id).copied().unwrap_or_default();
        let plan = select(old)?;
        let (from, to) = (old.tasks, plan.tasks);
        if plan == Default::default() {
            file.storage.remove(id);
        } else {
            file.storage.insert(id.to_owned(), plan);
        }
        if from != to {
            file.tracker_changes
                .entry(id.to_owned())
                .or_default()
                .push(TrackerChange {
                    at: crate::chat::now_ms(),
                    from,
                    to,
                });
        }
        apply(old, &|| self.save_projects_file(&file))
    }

    pub(crate) fn registry(&self, id: &str) -> io::Result<crate::registry::Registry> {
        use crate::registry::{repositories, Registry};
        let _guard = self.lock();
        let file = self.load_projects_file()?.ok_or_else(|| not_found(id))?;
        if !file.projects.iter().any(|p| p.id == id) {
            return Err(not_found(id));
        }
        let history = file.repo_history.get(id).map_or(&[][..], Vec::as_slice);
        Ok(Registry {
            project_id: id.into(),
            repositories: match history.last() {
                Some(c) => repositories(&c.repositories)?,
                None => Vec::new(),
            },
            storage: file.storage.get(id).copied().unwrap_or_default(),
            revision: history.len(),
        })
    }

    /// A repository list as an earlier version saved it: this one only reads them.
    #[cfg(test)]
    pub(crate) fn save_repositories(&self, id: &str, repositories: &[&str]) {
        let _guard = self.lock();
        let mut file = self.load_projects_file().unwrap().unwrap();
        file.repo_history
            .entry(id.to_owned())
            .or_default()
            .push(crate::registry::Change {
                at: 1,
                repositories: repositories.iter().map(|r| r.to_string()).collect(),
            });
        self.save_projects_file(&file).unwrap();
    }

    pub(crate) fn add_with_storage(
        &self,
        id: String,
        name: &str,
        folder: &str,
        kitchen: KitchenRef,
        plan: crate::storage::Plan,
    ) -> io::Result<Project> {
        self.add_record(id, name, folder, kitchen, plan, None)
    }

    /// Record one of the person's other Macs: a swarm there that shows with their Macs in every
    /// project, never under Projects. Written once, so it is never a project even for a moment.
    pub fn add_mac(&self, name: &str, folder: &str, kitchen: KitchenRef) -> io::Result<Project> {
        self.add_record(
            new_id(),
            name,
            folder,
            kitchen,
            Default::default(),
            Some(true),
        )
    }

    fn add_record(
        &self,
        id: String,
        name: &str,
        folder: &str,
        kitchen: KitchenRef,
        plan: crate::storage::Plan,
        remote_agent: Option<bool>,
    ) -> io::Result<Project> {
        let _g = self.lock();
        let mut file = self.load_projects_file()?.unwrap_or_default();
        let p = Project {
            id,
            name: name.trim().to_string(),
            folder: folder.to_string(),
            kitchen,
            chief: String::new(),
            subtitle: String::new(),
            remote_agent,
            improving: false,
        };
        validate(&p)?;
        refuse_help(&p.name)?;
        if plan != Default::default() {
            file.storage.insert(p.id.clone(), plan);
        }
        file.projects.push(p.clone());
        self.save_projects_file(&file)?;
        Ok(p)
    }

    /// Apply `change` to the stored project `id` (re-read under the lock, so a
    /// concurrent edit to other fields is never undone) and return the result.
    pub fn modify_project(
        &self,
        id: &str,
        change: impl FnOnce(&mut Project),
    ) -> io::Result<Project> {
        let _g = self.lock();
        let mut file = self.load_projects_file()?.unwrap_or_default();
        let slot = file
            .projects
            .iter_mut()
            .find(|x| x.id == id)
            .ok_or_else(|| not_found(id))?;
        let mut p = slot.clone();
        change(&mut p);
        validate(&p)?;
        // One already called "help" keeps its name through any other change.
        if p.name != slot.name {
            refuse_help(&p.name)?;
        }
        if p.chief != slot.chief {
            refuse_help(&p.chief)?;
        }
        *slot = p.clone();
        self.save_projects_file(&file)?;
        Ok(p)
    }

    /// New name, and a new subtitle when one is given (blank clears it).
    pub fn rename_project(
        &self,
        id: &str,
        name: &str,
        subtitle: Option<&str>,
    ) -> io::Result<Project> {
        self.modify_project(id, |p| {
            p.name = name.trim().to_string();
            if let Some(s) = subtitle {
                p.subtitle = s.trim().to_string();
            }
        })
    }

    /// What the human calls the project's Concierge; blank goes back to "Concierge".
    pub fn set_chief(&self, id: &str, chief: &str) -> io::Result<Project> {
        self.modify_project(id, |p| p.chief = chief.trim().to_string())
    }

    /// Show the project as a remote agent, or as a project again.
    pub fn set_remote_agent(&self, id: &str, agent: bool) -> io::Result<Project> {
        self.modify_project(id, |p| p.remote_agent = Some(agent))
    }

    /// Turn Keep improving on or off for the project.
    pub fn set_improving(&self, id: &str, on: bool) -> io::Result<Project> {
        // The improver schedule runs bd ready. Don't announce a working
        // schedule to the Concierge if it would check the wrong tracker.
        if on && self.storage(id)?.tasks != crate::storage::Tasks::Beads {
            return Err(io::Error::other(
                "Keep improving requires Beads for tasks in this project.",
            ));
        }
        self.modify_project(id, |p| p.improving = on)
    }

    /// Forget a project. Never touches its folder.
    pub fn remove_project(&self, id: &str) -> io::Result<()> {
        self.remove_project_record(id, None)
    }

    /// Forget a project and record a local project's preview cleanup in the same write.
    pub fn remove_project_with_preview_cleanup(&self, id: &str, relay: &str) -> io::Result<()> {
        self.remove_project_record(id, Some(relay))
    }

    fn remove_project_record(&self, id: &str, relay: Option<&str>) -> io::Result<()> {
        // Take these in the same order as a provider change. A write in progress
        // must finish before its plan and Keychain entry go away.
        let memory = self.memory_lock(id);
        let _memory = memory.lock().unwrap_or_else(|e| e.into_inner());
        let _g = self.lock();
        let mut file = self.load_projects_file()?.unwrap_or_default();
        let project = file
            .projects
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| not_found(id))?;
        if let Some(relay) = relay.filter(|_| project.is_local()) {
            file.preview_cleanup.insert(id.into(), relay.into());
        }
        file.projects.retain(|p| p.id != id);
        file.tracker_changes.remove(id);
        file.repo_history.remove(id);
        let plan = file.storage.remove(id);
        self.save_projects_file(&file)?;
        drop(_g);
        if plan.is_some_and(|p| p.remote()) {
            crate::storage::disconnect(id);
        }
        if let Err(e) = crate::worker_keys::forget_project(id) {
            eprintln!("yoke: couldn't delete a forgotten project's Worker keys: {e}");
        }
        // Its agents' output stops going to the server now, not once its room is closed.
        crate::node_server::follow_later(self.dir.clone());
        Ok(())
    }

    pub fn pending_preview_cleanup(&self) -> io::Result<BTreeMap<String, String>> {
        Ok(self
            .load_projects_file()?
            .unwrap_or_default()
            .preview_cleanup)
    }

    pub fn finish_preview_cleanup(&self, id: &str) -> io::Result<()> {
        let _g = self.lock();
        let mut file = self.load_projects_file()?.unwrap_or_default();
        if file.preview_cleanup.remove(id).is_some() {
            self.save_projects_file(&file)?;
        }
        Ok(())
    }

    /// Every logged action, oldest first.
    pub fn actions(&self) -> io::Result<Vec<ProjectAction>> {
        Ok(
            read_json::<ActionsFile>(&self.path("project-actions.json"))?
                .map(|f| f.actions)
                .unwrap_or_default(),
        )
    }

    pub fn log_action(&self, a: &ProjectAction) -> io::Result<()> {
        let g = self.lock();
        let mut actions = self.actions()?;
        actions.push(a.clone());
        self.save_actions(g, actions, &a.project)
    }

    /// Save the log, let go of the lock, then say `project`'s actions changed.
    fn save_actions(
        &self,
        locked: MutexGuard<'_, ()>,
        actions: Vec<ProjectAction>,
        project: &str,
    ) -> io::Result<()> {
        write_json(&self.path("project-actions.json"), &ActionsFile { actions })?;
        drop(locked);
        if let Some(tell) = self.on_action.get() {
            tell(project);
        }
        Ok(())
    }

    /// Mark action `id` undone, once: a second undo is refused.
    pub fn mark_undone(&self, id: &str) -> io::Result<ProjectAction> {
        let g = self.lock();
        let mut actions = self.actions()?;
        let a = actions
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or_else(|| not_found(id))?;
        if a.undone {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "that was already undone",
            ));
        }
        a.undone = true;
        let out = a.clone();
        self.save_actions(g, actions, &out.project)?;
        Ok(out)
    }

    /// Close action `id`'s Undo: it stays in the log, but isn't offered again.
    pub fn dismiss(&self, id: &str) -> io::Result<()> {
        let g = self.lock();
        let mut actions = self.actions()?;
        let a = actions
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or_else(|| not_found(id))?;
        a.dismissed = true;
        let project = a.project.clone();
        self.save_actions(g, actions, &project)
    }

    /// Hand an undo back: action `id` can be undone again.
    pub fn reopen(&self, id: &str) -> io::Result<()> {
        let g = self.lock();
        let mut actions = self.actions()?;
        let a = actions
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or_else(|| not_found(id))?;
        a.undone = false;
        let project = a.project.clone();
        self.save_actions(g, actions, &project)
    }

    pub fn get_project(&self, id: &str) -> io::Result<Project> {
        self.load_projects()?
            .unwrap_or_default()
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(|| not_found(id))
    }
}

/// Keep a local project with id `id` in the store at `dir`, for a test whose room names it.
#[cfg(test)]
pub(crate) fn keep_test_project(dir: &Path, id: &str) {
    let store = Store::new(dir.to_path_buf());
    let kitchen = KitchenRef {
        host: LOCAL.into(),
        name: String::new(),
    };
    let mut project = store.add_project(id, "/work/p", kitchen).unwrap();
    project.id = id.into();
    store.save_projects(&[project]).unwrap();
}

pub fn new_id() -> String {
    ulid::Ulid::new().to_string()
}

/// A dev build of the app gets `is.yoke.app.dev`, so it never reads or acts on
/// the installed app's projects, threads and rooms; [`Store::app_dir`] is the
/// deliberate exception for the command-line checks.
fn data_dir(chosen: Option<std::ffi::OsString>, dev: bool, home: &Path) -> PathBuf {
    match chosen.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None if dev => home.join("Library/Application Support/is.yoke.app.dev"),
        None => installed_dir(home),
    }
}

/// The installed app's own folder under `home`.
pub fn installed_dir(home: &Path) -> PathBuf {
    home.join("Library/Application Support/is.yoke.app")
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn validate(p: &Project) -> io::Result<()> {
    let bad = |m: &str| Err(io::Error::new(io::ErrorKind::InvalidInput, m.to_string()));
    if p.name.is_empty() {
        return bad("project name is empty");
    }
    if !p.folder.is_empty() && !p.folder.starts_with('/') {
        return bad("project folder must be an absolute path");
    }
    if p.kitchen.host.trim().is_empty() {
        return bad("kitchen host is empty");
    }
    Ok(())
}

fn refuse_help(name: &str) -> io::Result<()> {
    crate::preamble::refuse_help(name).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))
}

fn not_found(id: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("no project {id}"))
}

pub(crate) fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> io::Result<Option<T>> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("{}: {e}", path.display()),
            )
        }),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Write via a temp file and rename so a crash never leaves half a file.
pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let mut bytes = serde_json::to_vec_pretty(value).map_err(io::Error::other)?;
    bytes.push(b'\n');
    let result = fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_action_log_keeps_actions_and_undoes_each_once() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().join("s"));
        assert!(store.actions().unwrap().is_empty());
        let a = ProjectAction {
            id: "A1".into(),
            at: 1,
            project: "P".into(),
            kind: ActionKind::OwnTeam,
            summary: "moved".into(),
            before: Some(KitchenRef {
                host: LOCAL.into(),
                name: "old".into(),
            }),
            file: None,
            after: KitchenRef {
                host: LOCAL.into(),
                name: "new".into(),
            },
            undone: false,
            dismissed: false,
        };
        store.log_action(&a).unwrap();
        // Another store on the same folder reads it back: it's on disk.
        let again = Store::new(d.path().join("s"));
        assert_eq!(again.actions().unwrap(), std::slice::from_ref(&a));
        assert!(again.mark_undone("A1").unwrap().undone);
        assert_eq!(
            again.mark_undone("A1").unwrap_err().kind(),
            io::ErrorKind::InvalidInput,
            "a second undo is refused, as team::undo expects"
        );
        again.reopen("A1").unwrap();
        assert!(!store.actions().unwrap()[0].undone);
        assert_eq!(
            store.mark_undone("nope").unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn a_dev_build_keeps_its_data_apart_from_the_released_app() {
        let home = Path::new("/Users/someone");
        let release = data_dir(None, false, home);
        assert_eq!(
            release,
            home.join("Library/Application Support/is.yoke.app")
        );
        assert_eq!(
            data_dir(None, true, home),
            home.join("Library/Application Support/is.yoke.app.dev")
        );
        let chosen = Some(std::ffi::OsString::from("/tmp/guest"));
        assert_eq!(
            data_dir(chosen.clone(), true, home),
            PathBuf::from("/tmp/guest")
        );
        assert_eq!(data_dir(chosen, false, home), PathBuf::from("/tmp/guest"));
        assert_eq!(
            data_dir(Some("".into()), true, home),
            home.join("Library/Application Support/is.yoke.app.dev")
        );
    }

    #[test]
    fn this_dev_build_uses_the_dev_dir_and_the_checks_use_the_apps() {
        if std::env::var_os("YOKE_DATA_DIR").is_some_and(|d| !d.is_empty()) {
            eprintln!("skipped: YOKE_DATA_DIR is set, so both dirs are that one");
            return;
        }
        let own = if tauri::is_dev() {
            "is.yoke.app.dev"
        } else {
            "is.yoke.app"
        };
        assert!(Store::default_dir().ends_with(own));
        assert!(Store::app_dir().ends_with("is.yoke.app"));
    }

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().join("is.yoke.app"));
        (d, s)
    }

    fn local(name: &str) -> KitchenRef {
        KitchenRef {
            host: LOCAL.into(),
            name: name.into(),
        }
    }

    #[test]
    fn every_way_a_project_leaves_the_list_tells_the_node_at_once() {
        let (_d, s) = store();
        let told = || crate::node_server::told(s.dir());
        let a = s.add_project("A", "/a", local("a")).unwrap();
        let b = s.add_project("B", "/b", local("b")).unwrap();
        assert_eq!(told(), 0);
        s.remove_project(&a.id).unwrap();
        assert_eq!(told(), 1, "as Undo of an add, or a worker's disconnect");
        s.remove_project_with_preview_cleanup(&b.id, "https://relay.example")
            .unwrap();
        assert_eq!(told(), 2, "as Remove");
        // One that isn't there changes nothing, so there is nothing to tell.
        assert!(s.remove_project("gone").is_err());
        assert_eq!(told(), 2);
    }

    #[test]
    fn first_run_has_no_projects_file() {
        let (_d, s) = store();
        assert_eq!(s.load_projects().unwrap(), None);
    }

    #[test]
    fn add_rename_remove_persist_across_store_instances() {
        let (d, s) = store();
        let a = s.add_project("Alpha", "/tmp/a", local("a")).unwrap();
        let b = s.add_project("Beta", "/tmp/b", local("b")).unwrap();
        s.rename_project(&a.id, "  Alpha 2 ", Some(" the mic work "))
            .unwrap();
        s.remove_project(&b.id).unwrap();

        let reopened = Store::new(d.path().join("is.yoke.app"));
        let all = reopened.load_projects().unwrap().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(
            (all[0].name.as_str(), all[0].subtitle.as_str()),
            ("Alpha 2", "the mic work")
        );
        // A rename that names no subtitle keeps it; a blank one clears it.
        assert_eq!(
            s.rename_project(&a.id, "Alpha 3", None).unwrap().subtitle,
            "the mic work"
        );
        assert_eq!(
            s.rename_project(&a.id, "Alpha 3", Some(" "))
                .unwrap()
                .subtitle,
            ""
        );
        assert_eq!(all[0].id, a.id);
    }

    #[test]
    fn forgetting_keeps_local_preview_cleanup_until_it_finishes() {
        let (d, s) = store();
        let kept = s.add_project("Kept", "/tmp/kept", local("kept")).unwrap();
        let gone = s.add_project("Gone", "/tmp/gone", local("gone")).unwrap();
        let remote = s
            .add_project(
                "Remote",
                "/tmp/remote",
                KitchenRef {
                    host: "imac".into(),
                    name: "remote".into(),
                },
            )
            .unwrap();
        let relay = "https://relay.example";

        assert!(s.pending_preview_cleanup().unwrap().is_empty());
        s.remove_project_with_preview_cleanup(&gone.id, relay)
            .unwrap();
        s.remove_project_with_preview_cleanup(&remote.id, relay)
            .unwrap();
        s.save_projects(std::slice::from_ref(&kept)).unwrap();
        s.rename_project(&kept.id, "Still here", None).unwrap();

        let reopened = Store::new(d.path().join("is.yoke.app"));
        let projects = reopened.load_projects().unwrap().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "Still here");
        assert_eq!(
            reopened.pending_preview_cleanup().unwrap(),
            BTreeMap::from([(gone.id.clone(), relay.into())])
        );
        reopened.finish_preview_cleanup(&gone.id).unwrap();
        assert!(s.pending_preview_cleanup().unwrap().is_empty());
        assert_eq!(s.load_projects().unwrap(), Some(projects));
    }

    #[test]
    fn hand_edited_guidelines_that_are_not_utf8_still_read() {
        let (_d, s) = store();
        s.set_guidelines("x").unwrap();
        fs::write(s.path("guidelines.md"), b"Caf\xe9 first.\n").unwrap();
        assert_eq!(s.guidelines().unwrap(), "Caf\u{fffd} first.\n");
    }

    #[test]
    fn unreadable_guidelines_read_as_empty() {
        let (_d, s) = store();
        fs::create_dir_all(s.path("guidelines.md")).unwrap();
        assert!(s.guidelines().is_err());
        assert_eq!(s.guidelines_or_empty(), "");
    }

    #[test]
    fn guidelines_round_trip_and_start_empty() {
        let (d, s) = store();
        assert_eq!(s.guidelines().unwrap(), "");
        s.set_guidelines("  Lead with what needs me.\n").unwrap();
        let reopened = Store::new(d.path().join("is.yoke.app"));
        assert_eq!(reopened.guidelines().unwrap(), "Lead with what needs me.\n");
    }

    #[test]
    fn set_chief_trims_persists_and_clears() {
        let (d, s) = store();
        let a = s.add_project("Alpha", "/tmp/a", local("a")).unwrap();
        assert_eq!(s.set_chief(&a.id, "  AD ").unwrap().chief, "AD");
        let reopened = Store::new(d.path().join("is.yoke.app"));
        assert_eq!(reopened.get_project(&a.id).unwrap().chief, "AD");
        assert_eq!(s.set_chief(&a.id, " ").unwrap().chief, "");
        assert!(s.set_chief("nope", "AD").is_err());
    }

    #[test]
    fn nothing_saved_is_newly_named_help_and_a_project_already_named_it_keeps_it() {
        let (d, s) = store();
        let a = s.add_project("Alpha", "/tmp/a", local("a")).unwrap();
        for name in ["help", "Help"] {
            let why = format!("{name} is used by Yoke's Help: choose another name.");
            let refused = [
                s.add_project(name, "/tmp/b", local("b")),
                s.add_mac(name, "/tmp/b", local("b")),
                s.rename_project(&a.id, name, None),
                s.set_chief(&a.id, name),
            ];
            for r in refused {
                let e = crate::bridge::BridgeError::from(r.unwrap_err());
                assert_eq!(e, crate::bridge::BridgeError::Invalid(why.clone()));
            }
        }
        assert_eq!(
            s.load_projects().unwrap().unwrap(),
            std::slice::from_ref(&a)
        );
        s.add_project("helper", "/tmp/c", local("c")).unwrap();

        // Saved before the name was kept for Help.
        let old = Project {
            name: "Help".into(),
            chief: "help".into(),
            ..a
        };
        s.save_projects(std::slice::from_ref(&old)).unwrap();
        let s = Store::new(d.path().join("is.yoke.app"));
        assert_eq!(s.get_project(&old.id).unwrap(), old);
        let p = s.rename_project(&old.id, "Help", Some("the desk")).unwrap();
        assert_eq!((p.name.as_str(), p.subtitle.as_str()), ("Help", "the desk"));
        let p = s.set_improving(&old.id, true).unwrap();
        assert_eq!((p.name.as_str(), p.chief.as_str()), ("Help", "help"));
        assert_eq!(s.set_chief(&old.id, "AD").unwrap().name, "Help");
        assert_eq!(
            s.rename_project(&old.id, "Desk", None).unwrap().name,
            "Desk"
        );
    }

    #[test]
    fn a_mac_is_written_as_a_mac_in_one_save() {
        let (d, s) = store();
        let kitchen = KitchenRef {
            host: "mini.local".into(),
            name: "k".into(),
        };
        let m = s
            .add_mac("Mac mini", "/Users/me/Projects", kitchen)
            .unwrap();
        assert_eq!(m.remote_agent, Some(true));
        let reopened = Store::new(d.path().join("is.yoke.app"));
        assert_eq!(
            reopened.get_project(&m.id).unwrap().remote_agent,
            Some(true)
        );
    }

    #[test]
    fn remote_agent_choice_persists_and_old_files_have_none() {
        let (d, s) = store();
        let a = s
            .add_project("Pool House iMac", "/Users/me/Plow/agents/ph", local("a"))
            .unwrap();
        assert_eq!(a.remote_agent, None);
        assert!(!serde_json::to_string(&a).unwrap().contains("remote_agent"));
        s.set_remote_agent(&a.id, true).unwrap();
        let reopened = Store::new(d.path().join("is.yoke.app"));
        assert_eq!(
            reopened.get_project(&a.id).unwrap().remote_agent,
            Some(true)
        );
        assert_eq!(
            s.set_remote_agent(&a.id, false).unwrap().remote_agent,
            Some(false)
        );
    }

    #[test]
    fn keep_improving_persists_and_old_files_have_it_off() {
        let (d, s) = store();
        let a = s.add_project("Alpha", "/tmp/a", local("a")).unwrap();
        assert!(!a.improving);
        assert!(!serde_json::to_string(&a).unwrap().contains("improving"));
        assert!(s.set_improving(&a.id, true).unwrap().improving);
        let reopened = Store::new(d.path().join("is.yoke.app"));
        assert!(reopened.get_project(&a.id).unwrap().improving);
        assert!(!s.set_improving(&a.id, false).unwrap().improving);
        assert!(s.set_improving("nope", true).is_err());
    }

    #[test]
    fn keep_improving_cannot_schedule_beads_on_another_tracker() {
        use crate::storage::{Plan, Tasks};
        let (_dir, s) = store();
        for tasks in [Tasks::Linear, Tasks::Postgres] {
            let plan = Plan {
                tasks,
                ..Plan::default()
            };
            let p = s
                .add_with_storage(new_id(), "Alpha", "/tmp/a", local("a"), plan)
                .unwrap();
            let error = s.set_improving(&p.id, true).unwrap_err();
            assert!(error.to_string().contains("requires Beads"));
            assert!(!s.get_project(&p.id).unwrap().improving);
            assert!(!s.set_improving(&p.id, false).unwrap().improving);
        }
    }

    #[test]
    fn remove_never_touches_the_folder() {
        let (d, s) = store();
        let folder = d.path().join("proj");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("keep.txt"), "x").unwrap();
        let p = s
            .add_project("P", folder.to_str().unwrap(), local("p"))
            .unwrap();
        s.remove_project(&p.id).unwrap();
        assert!(folder.join("keep.txt").exists());
    }

    #[test]
    fn rejects_empty_name_and_relative_folder() {
        let (_d, s) = store();
        assert!(s.add_project(" ", "/tmp", local("x")).is_err());
        assert!(s.add_project("X", "relative/path", local("x")).is_err());
    }

    #[test]
    fn removing_unknown_id_is_an_error() {
        let (_d, s) = store();
        s.save_projects(&[]).unwrap();
        assert_eq!(
            s.remove_project("nope").unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn config_round_trips() {
        let (_d, s) = store();
        let mut c = Config {
            user_name: "Pat".into(),
            ..Default::default()
        };
        c.tools.kitchen = Some("/x/kitchen".into());
        c.remote_tools.insert(
            "imac".into(),
            ToolPaths {
                bd: Some("/y/bd".into()),
                ..Default::default()
            },
        );
        s.save_config(&c).unwrap();
        assert_eq!(s.load_config().unwrap(), c);
    }

    #[test]
    fn seed_file_is_read() {
        let (_d, s) = store();
        fs::create_dir_all(s.dir()).unwrap();
        fs::write(
            s.dir().join("seed.json"),
            r#"{"projects":[{"name":"Remote","kitchen":{"host":"box"}}]}"#,
        )
        .unwrap();
        let seed = s.load_seed().unwrap().unwrap();
        assert_eq!(seed[0].kitchen.host, "box");
        assert_eq!(seed[0].kitchen.name, "");
        assert_eq!(seed[0].folder, "");
    }

    #[test]
    fn concurrent_renames_and_adds_lose_nothing() {
        let (_d, s) = store();
        let s = std::sync::Arc::new(s);
        let base = s.add_project("Base", "/tmp/b", local("b")).unwrap();
        let threads: Vec<_> = (0..16)
            .map(|i| {
                let s = s.clone();
                let id = base.id.clone();
                std::thread::spawn(move || {
                    s.add_project(&format!("P{i}"), "/tmp/p", local("p"))
                        .unwrap();
                    s.modify_project(&id, |p| p.folder = format!("/tmp/f{i}"))
                        .unwrap();
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let all = s.load_projects().unwrap().unwrap();
        assert_eq!(all.len(), 17);
        assert_eq!(all[0].name, "Base");
    }

    #[test]
    fn modify_rereads_so_other_fields_survive() {
        let (_d, s) = store();
        let p = s.add_project("Old", "/tmp/x", local("")).unwrap();
        let stale = p.clone();
        s.rename_project(&p.id, "New", None).unwrap();
        // A writer holding a stale copy only changes the field it owns.
        s.modify_project(&stale.id, |q| q.kitchen.name = "found".into())
            .unwrap();
        let now = s.get_project(&p.id).unwrap();
        assert_eq!(
            (now.name.as_str(), now.kitchen.name.as_str()),
            ("New", "found")
        );
    }

    #[test]
    fn a_project_ticked_before_agents_were_sent_waits_for_the_host() {
        // A config written before agents' conversations went to Sparkle: only the old list.
        let mut c: Config = serde_json::from_str(r#"{"sparkle_projects":["old"]}"#).unwrap();
        assert!(c.sparkle_agents_pending("old"));
        assert!(
            !c.sparkle_agents_pending("never"),
            "an unticked project has nothing to ask"
        );
        // Ticking in Settings names agents' conversations, so it allows them at once.
        c.set_sparkle("new", true);
        assert!(!c.sparkle_agents_pending("new"));
        assert!(
            !c.allow_sparkle_agents("never"),
            "only a ticked project can be allowed"
        );
        assert!(c.sparkle_agent_projects.iter().all(|p| p != "never"));
        assert!(c.allow_sparkle_agents("old"));
        assert!(!c.sparkle_agents_pending("old"));
        // The answer is kept, and unticking forgets it, so ticking again asks nothing new.
        let back: Config = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert!(!back.sparkle_agents_pending("old"));
        c.set_sparkle("old", false);
        assert!(c.sparkle_agent_projects.iter().all(|p| p != "old"));
        assert!(!c.sparkle_agents_pending("old"));
    }

    #[test]
    fn a_project_ticked_before_transcripts_were_named_waits_for_the_host() {
        // Ticked, and agents' conversations already allowed in Memory, before transcripts.
        let mut c: Config = serde_json::from_str(
            r#"{"sparkle_projects":["old"],"sparkle_agent_projects":["old"]}"#,
        )
        .unwrap();
        assert!(!c.sparkle_agents_pending("old"));
        assert!(c.sparkle_transcripts_pending("old", &chef()));
        assert!(!c.sparkle_transcripts_allowed("old", &chef()));
        assert!(!c.sparkle_transcripts_pending("never", &chef()));
        assert!(!c.sparkle_transcripts_allowed("never", &chef()));
        // Ticking in Settings names transcripts, so it allows them at once.
        c.set_sparkle("new", true);
        assert!(c.sparkle_transcripts_allowed("new", &chef()));
        assert!(!c.sparkle_transcripts_pending("new", &chef()));
        // Memory's yes allows them, and is kept.
        assert!(c.allow_sparkle_agents("old"));
        assert!(c.sparkle_transcripts_allowed("old", &chef()));
        let back: Config = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert!(back.sparkle_transcripts_allowed("old", &chef()));
        // Unticking forgets it.
        c.set_sparkle("old", false);
        assert!(!c.sparkle_transcripts_allowed("old", &chef()));
        assert!(c.sparkle_transcript_projects.iter().all(|p| p != "old"));
    }

    /// The ids the swarm runtime knows a swarm by.
    fn chef() -> Vec<String> {
        vec!["i1".into()]
    }

    #[test]
    fn a_swarm_whose_lead_was_handed_an_imessage_sends_no_session_to_memory() {
        let other = vec!["i2".to_string()];
        let mut c = Config::default();
        c.set_sparkle("p1", true);
        c.set_sparkle("p2", true);
        assert!(c.sparkle_transcripts_allowed("p1", &chef()));
        assert!(c.hold_imessage_swarm(&chef()));
        assert!(!c.hold_imessage_swarm(&chef()), "noted once");
        // Every project in that swarm, not only the one whose lead was handed it.
        assert!(!c.sparkle_transcripts_allowed("p1", &chef()));
        assert!(!c.sparkle_transcripts_allowed("p2", &chef()));
        assert!(
            c.sparkle_transcripts_allowed("p2", &other),
            "another swarm's still go"
        );
        assert!(
            !c.sparkle_transcripts_allowed("p2", &[]),
            "a swarm that couldn't be found never sends"
        );
        // Memory doesn't ask for them, and neither ticking again nor its yes lets them go.
        let mut old: Config =
            serde_json::from_str(r#"{"sparkle_projects":["p3"],"sparkle_agent_projects":["p3"]}"#)
                .unwrap();
        assert!(old.sparkle_transcripts_pending("p3", &chef()));
        old.hold_imessage_swarm(&chef());
        assert!(!old.sparkle_transcripts_pending("p3", &chef()));
        c.set_sparkle("p1", false);
        c.set_sparkle("p1", true);
        c.allow_sparkle_agents("p1");
        assert!(!c.sparkle_transcripts_allowed("p1", &chef()));
        let back: Config = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert_eq!(back.imessage_swarms, chef());
        assert!(!back.sparkle_transcripts_allowed("p1", &chef()));
    }

    #[test]
    fn corrupt_config_is_moved_aside_not_fatal() {
        let (_d, s) = store();
        fs::create_dir_all(s.dir()).unwrap();
        fs::write(s.dir().join("config.json"), "{oops").unwrap();
        assert_eq!(s.load_config_or_reset().unwrap(), Config::default());
        let bad: Vec<_> = fs::read_dir(s.dir())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.starts_with("config.json.") && n.ends_with(".bad"))
            .collect();
        assert_eq!(bad.len(), 1);
        assert_eq!(fs::read_to_string(s.dir().join(&bad[0])).unwrap(), "{oops");
    }

    #[test]
    fn corrupt_file_is_an_error_not_a_reset() {
        let (_d, s) = store();
        fs::create_dir_all(s.dir()).unwrap();
        fs::write(s.dir().join("projects.json"), "{not json").unwrap();
        assert_eq!(
            s.load_projects().unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}
