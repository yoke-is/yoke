//! Agents kept for one person, who take no shared work: not from the work order, the idle check,
//! the backlog drain or automatic staffing, and nothing retires one for being idle.
//!
//! Each is a file on the Mac the agent runs on, `~/.yoke/reserved/SWARM.AGENT`, named for the
//! swarm's id (a swarm can be renamed) and the agent, and holding the person's member id. The file
//! being there is the reservation, whatever it holds, so one cut short still counts. All are in one
//! folder, so one listing says who is reserved or fails: then nobody is given shared work or retired.
//! An agent of the Mac's own node is `node.ID` there, by the id it was first started with.

use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::time::Duration;

use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result, CALL_TIMEOUT};
use crate::store::Project;

/// The swarm an agent of a Mac's own node is filed under; it has none, and a swarm's id is never
/// this.
const NODE: &str = "node";

/// The person's member id an agent of this Mac's own node is kept for, in `yoke` (`~/.yoke`), by
/// the id it was first started with, which it keeps however often it is woken. Empty when the file
/// doesn't say who: it is reserved, for nobody that can be told.
pub(crate) fn kept_for(yoke: &Path, first_id: &str) -> io::Result<Option<String>> {
    let file = yoke.join("reserved").join(format!("{NODE}.{first_id}"));
    match std::fs::read_to_string(file) {
        Ok(member) => Ok(Some(member.trim().into())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Whether any agent of this Mac's own node may be reserved.
pub(crate) fn any_on_node(yoke: &Path) -> bool {
    match std::fs::read_dir(yoke.join("reserved")) {
        Ok(files) => files.flatten().any(|f| {
            let name = f.file_name();
            name.to_string_lossy().starts_with("node.")
        }),
        Err(e) => e.kind() != io::ErrorKind::NotFound,
    }
}

/// Prints the `SWARM.AGENT` of each reserved agent on this Mac, nothing when there is no such
/// folder, and fails when they can't be listed. The slash makes a file in the folder's place fail.
pub const LIST: &str =
    r#"{ held=~/.yoke/reserved; { [ ! -e "$held" ] && [ ! -L "$held" ]; } || ls -A "$held/"; }"#;

/// How long a person's message waits to learn who is reserved, before it goes on as if all are.
pub(crate) const MESSAGE_WAITS: Duration = Duration::from_secs(5);

/// Who is reserved on one Mac, as listed just now.
pub(crate) struct Reserved(BTreeSet<String>);

impl Reserved {
    pub(crate) fn read(b: &KitchenBridge, host: &str) -> Result<Self> {
        Self::read_within(b, host, CALL_TIMEOUT)
    }

    pub(crate) fn read_within(b: &KitchenBridge, host: &str, timeout: Duration) -> Result<Self> {
        let out = b
            .run_script_until(host, LIST, timeout, &|| false)?
            .expect("never cancelled");
        if !out.success() {
            return Err(BridgeError::Failed(format!(
                "Which agents are reserved for one person can't be read: {}",
                out.stderr.trim()
            )));
        }
        Ok(Self(out.stdout.lines().map(str::to_string).collect()))
    }

    /// Whether `agent` of the swarm with the id `swarm` is kept for one person.
    pub(crate) fn has(&self, swarm: &str, agent: &str) -> bool {
        self.0.contains(&format!("{swarm}.{agent}"))
    }

    /// Every name kept in the swarm `swarm`, those of agents no longer in it included.
    pub(crate) fn names<'a>(&'a self, swarm: &'a str) -> impl Iterator<Item = &'a str> {
        (self.0.iter()).filter_map(move |f| f.strip_prefix(swarm)?.strip_prefix('.'))
    }
}

/// The project's swarm without its reserved agents: who shared work can go to.
pub(crate) fn others(b: &KitchenBridge, project: &Project) -> Result<KitchenStatus> {
    let mut swarm = b.status(project)?;
    let kept = Reserved::read(b, &project.kitchen.host)?;
    swarm
        .agents
        .retain(|a| !kept.has(&swarm.kitchen_id, &a.name));
    Ok(swarm)
}
