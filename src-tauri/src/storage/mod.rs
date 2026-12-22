//! The host picks the providers on creation and can switch an existing Board.
//! Keep credentials in Keychain. Never send stored secrets back to a window.
use crate::bridge::{BridgeError, Result};
#[cfg(not(test))]
use crate::keychain;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::path::Path;
#[cfg(test)]
use tests::keychain;

mod chat;
mod cloud;
pub(crate) use cloud::{change_memory, MemoryChoice};
mod linear;
mod tracker;
pub(crate) use tracker::{linear_destinations, switch, verify_selection, Destination, Selection};
mod memories;
mod pg;
mod tasks;
#[cfg(test)]
mod tests;

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tasks {
    #[default]
    Beads,
    Postgres,
    Linear,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Memories {
    #[default]
    Beads,
    Markdown,
    Postgres,
    MemoryStack,
    MemoryCloud,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Chat {
    #[default]
    Jsonl,
    Postgres,
    WebDav,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Environment {
    #[default]
    Local,
    Staging,
    Prod,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Plan {
    #[serde(default)]
    pub environment: Environment,
    pub tasks: Tasks,
    pub memories: Memories,
    pub chat: Chat,
}

impl Plan {
    fn postgres(self) -> bool {
        self.tasks == Tasks::Postgres
            || self.memories == Memories::Postgres
            || self.chat == Chat::Postgres
    }

    pub fn remote(self) -> bool {
        self.postgres()
            || self.tasks == Tasks::Linear
            || matches!(self.memories, Memories::MemoryStack | Memories::MemoryCloud)
            || self.chat == Chat::WebDav
    }

    pub fn needs_beads(self) -> bool {
        self.tasks == Tasks::Beads || self.memories == Memories::Beads
    }

    pub fn summary(self) -> String {
        if self == Self::default() {
            return String::new();
        }
        format!(
            " Tasks use {:?}, saved memories use {:?} and chat logs use {}.",
            self.tasks,
            self.memories,
            match self.chat {
                Chat::Jsonl => "local JSONL",
                Chat::WebDav => "WebDAV",
                Chat::Postgres => "Postgres",
            }
        )
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct Credentials {
    database: String,
    linear: String,
    team: String,
    #[serde(default)]
    team_id: String,
    linear_project: Option<String>,
    endpoint: String,
    memorystack: String,
    memorycloud: String,
    archive: String,
    username: String,
    password: String,
}

#[derive(Default, Deserialize)]
pub struct Setup {
    #[serde(flatten)]
    pub plan: Plan,
    #[serde(default)]
    credentials: Credentials,
}

fn refused(s: &str) -> BridgeError {
    BridgeError::Refused(s.into())
}

fn secure_url(s: &str) -> bool {
    tauri::Url::parse(s).is_ok_and(|url| {
        url.scheme() == "https"
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

impl Setup {
    fn validate(&self) -> Result<()> {
        let c = &self.credentials;
        if self.plan.postgres() {
            pg::config(&c.database)?;
        }
        if self.plan.tasks == Tasks::Linear
            && (c.linear.trim().is_empty()
                || c.team.is_empty()
                || !c
                    .team
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == '_'))
        {
            return Err(refused("Enter a Linear team key and personal API key."));
        }
        if self.plan.memories == Memories::MemoryCloud {
            cloud::validate(c)?;
        }
        if self.plan.memories == Memories::MemoryStack
            && (c.memorystack.trim().is_empty() || !secure_url(&c.endpoint))
        {
            return Err(refused(
                "Enter a trusted MemoryStack HTTPS API address and key.",
            ));
        }
        if self.plan.chat == Chat::WebDav
            && (!secure_url(&c.archive)
                || c.username.is_empty()
                || c.username.contains(':')
                || c.password.is_empty())
        {
            return Err(refused(
                "Enter a private WebDAV HTTPS folder, username and app password.",
            ));
        }
        Ok(())
    }

    // Run checks before publishing the project. A credentials failure must
    // never leave a project running with the default providers.
    pub fn prepare(&mut self, dir: &Path, id: &str) -> Result<()> {
        self.validate()?;
        if !self.plan.remote() {
            return Ok(());
        }
        let c = &self.credentials;
        if self.plan.tasks == Tasks::Linear {
            self.credentials.team_id = linear::team(dir, c)?;
            self.credentials.linear_project = None;
        }
        let c = &self.credentials;
        if self.plan.memories == Memories::MemoryStack {
            memories::list_stack(dir, id, c)?;
        }
        if self.plan.memories == Memories::MemoryCloud {
            cloud::list(dir, id, c)?;
        }
        if self.plan.chat == Chat::WebDav {
            chat::check_folder(dir, c)?;
        }
        if self.plan.postgres() {
            pg::prepare(dir, c, self.plan)?;
        }
        let bytes = serde_json::to_vec(c).map_err(|_| refused(KEYCHAIN))?;
        keychain::set(SERVICE, id, &bytes).map_err(|_| refused(KEYCHAIN))
    }
}

const SERVICE: &str = "is.yoke.app.project-storage";
const KEYCHAIN: &str =
    "Yoke couldn’t access this project’s credentials. Unlock your login Keychain and try again.";

pub fn disconnect(id: &str) {
    if keychain::delete(SERVICE, id).is_err() {
        eprintln!("yoke: could not remove the project storage Keychain item for {id}");
    }
}

fn credentials(dir: &Path, id: &str) -> Result<Credentials> {
    running(dir)?;
    let bytes = keychain::get(SERVICE, id)
        .ok()
        .flatten()
        .ok_or_else(|| refused(KEYCHAIN))?;
    serde_json::from_slice(&bytes).map_err(|_| refused(KEYCHAIN))
}

// There is one Stop for this application. It takes effect even when its
// marker cannot be persisted. Standalone tools also check the disk marker.
static STOP: std::sync::OnceLock<std::sync::Weak<crate::stop::Stop>> = std::sync::OnceLock::new();
pub(crate) fn watch_stop(stop: &std::sync::Arc<crate::stop::Stop>) {
    let _ = STOP.set(std::sync::Arc::downgrade(stop));
}

fn running(dir: &Path) -> Result<()> {
    let live = STOP.get().and_then(std::sync::Weak::upgrade);
    running_with(dir, live.as_deref())
}

fn running_with(dir: &Path, stop: Option<&crate::stop::Stop>) -> Result<()> {
    if stop.is_some_and(crate::stop::Stop::is_stopped) {
        return Err(refused("Storage is paused. Resume Yoke to reconnect."));
    }
    match std::fs::metadata(dir.join(crate::stop::FILE)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(refused("Storage is paused. Resume Yoke to reconnect.")),
    }
}

fn http(dir: &Path) -> Result<ureq::Agent> {
    running(dir)?;
    Ok(ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(12))
        .redirects(0)
        .build())
}

fn success(
    response: std::result::Result<ureq::Response, ureq::Error>,
    message: &str,
) -> Result<ureq::Response> {
    response
        .ok()
        .filter(|r| (200..300).contains(&r.status()))
        .ok_or_else(|| refused(message))
}

pub(crate) use chat::archive;
pub(crate) use memories::{delete_memory, read_memories, save_memory};
pub(crate) use tasks::{Change, TaskStore};

/// What a worker with its own provider access needs. The app's credentials
/// never travel to a worker, including a worker on a remote Mac.
#[derive(Default, Debug, Clone, PartialEq)]
pub(crate) struct Brief {
    pub registry: String,
    pub tasks: Option<String>,
    pub memories: Option<String>,
    pub hosted_memory: bool,
    /// The project kept memories in bd and has moved to its server, where they are saved now.
    pub server_memory: bool,
}

/// `beads::clear_to_take` in words, for an agent that claims in the tracker itself.
const CLEAR_TO_TAKE: &str = "Never claim a task that has a child task (one whose parent is it)
             not yet closed: what is left of it is in its children. Never claim one labelled
             one-reading, or one with a task or epic above it, at any level, labelled so.";

/// What an agent is told about a Linear project's tasks; `scope` names the team, and the Linear
/// project when there is one.
fn linear_tasks(scope: &str) -> String {
    format!(
        "Use only Linear team {scope}. Use its native issue identifiers, workflow states
             and comments. Label epics epic. Map P0 to Urgent, P1 to High, P2 to Medium,
             P3 to Low and P4 to No priority. Claim an issue only if unassigned.
             {CLEAR_TO_TAKE} A completed or canceled issue counts as closed."
    )
}

pub(crate) fn brief(store: &Store, project: &crate::store::Project) -> Result<Brief> {
    let id = &project.id;
    let (registry, _) = store.registry(id, None)?;
    let plan = registry.storage;
    let tasks = match plan.tasks {
        Tasks::Beads => None,
        Tasks::Postgres => Some(format!(
            "Use Postgres yoke.tasks only for project_id '{id}'. Store title, description,
             status (open, in_progress, blocked or closed), issue_type (task or epic), labels,
             priority (0 to 4), assignee and parent (the id of the task or epic it is under,
             if any) in the task JSON object. Insert with project_id and
             task, returning id. Append objects with author, text and created_at to the comments
             JSON array. Scope updates by project_id and id. Claim with a conditional update
             only if unassigned. {CLEAR_TO_TAKE}"
        )),
        Tasks::Linear => {
            let creds = credentials(store.dir(), id)?;
            let mut team = creds.team;
            if let Some(project) = creds.linear_project {
                team.push_str(&format!(", only issues in Linear project ID {project}"));
            }
            Some(linear_tasks(&team))
        }
    };
    let memories = match plan.memories {
        Memories::Beads => None,
        Memories::Markdown if project.is_local() => Some(format!(
            "Save KEY.md in {} on the host Mac. The file holds just the memory text.",
            store.dir().join("saved-memories").join(id).display()
        )),
        Memories::Markdown => Some(
            "The Markdown folder is on the host Mac. Ask the host to save the text in Yoke
             if you cannot reach it."
                .into(),
        ),
        Memories::Postgres => Some(format!(
            "Use Postgres yoke.memories with project_id '{id}', key and body.
             Scope every read and write to that project_id."
        )),
        Memories::MemoryCloud => Some(format!(
            "Use Memory Stack at memory-stack.com only for saved memories in project yoke-{id}. Begin each entry with Yoke · KEY on its own line."
        )),
        Memories::MemoryStack => Some(format!(
            "Use the configured MemoryStack deployment with user_id '{id}'.
             Import the exact content with metadata yoke_project '{id}' and yoke_key KEY,
             updating an existing record by its id."
        )),
    };
    Ok(Brief {
        hosted_memory: plan.memories == Memories::MemoryCloud,
        server_memory: plan.memories == Memories::Beads
            && project.is_local()
            && crate::project_tasks::moved(std::path::Path::new(&project.folder)),
        tasks,
        memories,
        registry: registry.instructions(crate::registry::saved_room(store.dir(), id).as_deref()),
    })
}
